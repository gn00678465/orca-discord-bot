// Request lifecycle adapted from aliuda/orca-lark-bot (MIT) src/bridge-engine.ts; see NOTICE.
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from './bot/callback-server'
import type { BotDispatcher } from './bot/webhook-dispatcher'
import { renderProgress, splitMessage, type ProgressStage } from './discord/format'
import type { DiscordMessagePayload } from './discord/gateway'
import type { DiscordOutbound } from './discord/rest'
import {
  buildAppScope,
  buildConversationKey,
  evaluateIncomingMessage,
  evaluateNotifyTarget,
  generatePairingCode,
  parseAllowedChannelIds,
  stripBotMentions
} from './guard'
import { resolveBotRoutes } from './routes'
import { EDIT_WINDOW_MS, type BridgeStore } from './store'
import type { BridgeRequestRecord, BridgeSettings, ConversationBinding } from './types'

const WORKING_EMOJI = '⏳'
const DONE_EMOJI = '✅'
/** Discord thread channel types: announcement, public and private threads. */
const THREAD_TYPES = new Set([10, 11, 12])
const DISCORD_EPOCH_MS = 1420070400000

/** Creation time encoded in a Discord snowflake id; NaN for anything that is not one. */
function snowflakeTime(id: string): number {
  return /^\d+$/.test(id) ? Number(BigInt(id) >> 22n) + DISCORD_EPOCH_MS : NaN
}

export interface BridgeEngineOptions {
  store: BridgeStore
  getSettings: () => BridgeSettings
  getRest: () => DiscordOutbound | null
  getIdentity: () => { botUserId?: string; applicationId?: string }
  getDispatcher: () => BotDispatcher
  onChanged?: () => void
  onNotify?: (title: string, body: string) => void
  now?: () => number
  log?: (msg: string) => void
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Discord <-> Orca Bot request state machine:
 *   received -> dispatched -> completed | failed | timeout -> posted
 */
export class BridgeEngine {
  private readonly o: Required<Omit<BridgeEngineOptions, 'onNotify'>> & Pick<BridgeEngineOptions, 'onNotify'>
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * request_ids whose terminal message is being posted. Checked and claimed in the same tick as the
   * stored-state check, so concurrent complete/fail/timeout calls post at most one result.
   */
  private readonly settling = new Set<string>()
  /** Owner-state read-modify-writes run one at a time, so concurrent `/pair` attempts all count. */
  private ownerGate: Promise<unknown> = Promise.resolve()
  /** channel id -> thread parent id (null when the channel is not a thread). */
  private readonly parentCache = new Map<string, string | null>()

  constructor(options: BridgeEngineOptions) {
    this.o = {
      ...options,
      onChanged: options.onChanged ?? (() => undefined),
      now: options.now ?? (() => Date.now()),
      log: options.log ?? (() => undefined)
    }
  }

  private get now(): number {
    return this.o.now()
  }

  /** Restores persisted state and re-arms (or fires) the timeouts of in-flight requests. */
  async initialize(): Promise<void> {
    await this.o.store.load()
    for (const req of this.o.store.listRequests(Infinity)) {
      if (req.status === 'dispatched' || req.status === 'received') {
        if (req.deadlineAt <= this.now) await this.handleTimeout(req.requestId)
        else this.scheduleTimeout(req.requestId, req.deadlineAt - this.now)
      }
    }
  }

  /** Posts timeout notices that could not reach Discord earlier; called once REST is usable again. */
  async deliverPendingTimeouts(): Promise<void> {
    await this.o.store.load()
    for (const req of this.o.store.listRequests(Infinity)) {
      if (req.status === 'timeout') await this.transitionTerminal(req.requestId, 'timeout', {}, false)
    }
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  getStats(): { totalRequests: number; inFlight: number; notifications: number } {
    const stats = { totalRequests: 0, inFlight: 0, notifications: 0 }
    for (const r of this.o.store.listRequests(50)) {
      if (r.kind === 'notify') stats.notifications++
      else {
        stats.totalRequests++
        if (r.status === 'received' || r.status === 'dispatched') stats.inFlight++
      }
    }
    return stats
  }

  private withOwnerGate<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.ownerGate.then(fn, fn)
    this.ownerGate = next.catch(() => undefined)
    return next
  }

  async createPairingCode(): Promise<{ code: string; expiresAt: number }> {
    await this.o.store.load()
    const pendingCode = generatePairingCode(this.now)
    await this.withOwnerGate(() => this.o.store.saveOwnerState({ ...this.o.store.getOwnerState(), pendingCode }))
    this.o.onChanged()
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(): Promise<void> {
    await this.o.store.load()
    await this.withOwnerGate(() => this.o.store.saveOwnerState({}))
    this.o.onChanged()
  }

  private clearTimer(requestId: string): void {
    const timer = this.timers.get(requestId)
    if (timer) clearTimeout(timer)
    this.timers.delete(requestId)
  }

  private scheduleTimeout(requestId: string, delayMs: number): void {
    this.clearTimer(requestId)
    const timer = setTimeout(() => {
      this.timers.delete(requestId)
      void this.handleTimeout(requestId)
    }, Math.max(10, delayMs))
    ;(timer as unknown as { unref?: () => void }).unref?.()
    this.timers.set(requestId, timer)
  }

  /** Thread parent of `channelId`, from REST once per channel. Unknown -> undefined (fails closed). */
  private async resolveParent(channelId: string): Promise<string | undefined> {
    if (this.parentCache.has(channelId)) return this.parentCache.get(channelId) ?? undefined
    const rest = this.o.getRest()
    if (!rest) return undefined
    try {
      const channel = await rest.getChannel(channelId)
      const parent = THREAD_TYPES.has(channel.type) && channel.parent_id ? channel.parent_id : null
      this.parentCache.set(channelId, parent)
      return parent ?? undefined
    } catch (err) {
      this.o.log(`could not look up channel for thread parent: ${errorText(err)}`)
      return undefined
    }
  }

  private async reply(msg: DiscordMessagePayload, text: string): Promise<void> {
    await this.o.getRest()?.sendMessage(msg.channel_id, text, msg.id).catch((err) => {
      this.o.log(`reply failed: ${errorText(err)}`)
    })
  }

  /** Posts `text` as one or more messages, the first replying to `replyTo`. Returns the first id. */
  private async postChunks(rest: DiscordOutbound, channelId: string, text: string, replyTo?: string): Promise<string> {
    let firstId = ''
    for (const [i, chunk] of splitMessage(text).entries()) {
      const id = await rest.sendMessage(channelId, chunk, i === 0 ? replyTo : undefined)
      if (i === 0) firstId = id
    }
    return firstId
  }

  /**
   * Entry point for every Gateway MESSAGE_CREATE and full MESSAGE_UPDATE. Ignored messages are
   * dropped before any storage write; everything else is deduplicated by message id, then answered
   * or dispatched. An edit is only acted on when it dispatches a message that never had a request,
   * so editing in a missing @mention works and nothing is answered twice.
   */
  async handleIncomingMessage(
    msg: DiscordMessagePayload,
    edited = false
  ): Promise<{ handled: boolean; reason?: string; requestId?: string }> {
    // Written as a negation so a NaN (non-snowflake id) also counts as too old.
    if (edited && !(this.now - snowflakeTime(msg.id) <= EDIT_WINDOW_MS)) return { handled: false, reason: 'edit_too_old' }
    await this.o.store.load()
    const settings = this.o.getSettings()
    const identity = this.o.getIdentity()
    const allowedChannelIds = parseAllowedChannelIds(settings.allowedChannelIds)
    const { defaultRoute, routes } = resolveBotRoutes(settings)

    let parentChannelId: string | undefined
    const mentioned = Boolean(identity.botUserId && (msg.mentions ?? []).some((m) => m.id === identity.botUserId))
    const ownerUnmentioned = !settings.requireMention && msg.author.id === this.o.store.getOwnerState().ownerUserId
    if (msg.guild_id && (mentioned || ownerUnmentioned) && !allowedChannelIds.includes(msg.channel_id)) {
      parentChannelId = await this.resolveParent(msg.channel_id)
    }

    const applicationId = identity.applicationId ?? ''
    const chatType = msg.guild_id ? 'guild' : 'dm'
    const senderName = msg.author.global_name || msg.author.username || msg.author.id
    // Only storage writes run inside the gate; Discord and webhook calls happen after it.
    const gated = await this.withOwnerGate(async () => {
      const decision = evaluateIncomingMessage(msg, {
        ownerState: this.o.store.getOwnerState(),
        allowedChannelIds,
        defaultRoute,
        routes,
        botUserId: identity.botUserId,
        requireMention: settings.requireMention,
        parentChannelId,
        now: this.now
      })
      if (decision.action === 'ignore') return decision
      if (edited && decision.action !== 'dispatch') return { action: 'ignore' as const, reason: 'edit_without_dispatch' as const }
      if (decision.action !== 'dispatch') {
        if (!(await this.o.store.claimMessageId(msg.id, this.now))) return null
        if (decision.nextOwnerState) await this.o.store.saveOwnerState(decision.nextOwnerState)
        return decision
      }
      // The request record itself marks a dispatched message as seen: a separate dedupe write could
      // survive a crash that the record did not, and the replay would then be dropped.
      if (this.o.store.hasRequestForMessage(msg.id)) return null
      const createdAt = this.now
      const record = await this.o.store.saveRequest({
        requestId: `req_${randomUUID()}`,
        messageId: msg.id,
        channelId: msg.channel_id,
        chatType,
        conversationKey: buildConversationKey({ applicationId, targetBot: decision.targetBot, guildId: msg.guild_id, channelId: msg.channel_id }),
        authorId: msg.author.id,
        senderName,
        rawText: stripBotMentions(msg.content, identity.botUserId),
        promptText: decision.promptText,
        targetBot: decision.targetBot,
        status: 'received',
        progressHistory: [],
        createdAt,
        updatedAt: createdAt,
        deadlineAt: createdAt + Math.max(5, settings.requestTimeoutSec) * 1000
      })
      return { ...decision, record }
    })
    if (!gated) {
      this.o.log(`deduped duplicate Discord message ${msg.id}`)
      return { handled: false, reason: 'duplicate_message' }
    }
    const decision = gated
    if (decision.action === 'ignore') return { handled: false, reason: decision.reason }

    if (decision.action === 'pair_success' || decision.action === 'reply_only') {
      await this.reply(msg, decision.replyText)
      if (decision.action === 'pair_success') this.o.onNotify?.('Discord Bot owner 已配對', `owner user id: ${msg.author.id}`)
      this.o.onChanged()
      return { handled: true, reason: decision.action === 'pair_success' ? 'pair_success' : decision.reason }
    }

    const { requestId, createdAt, targetBot, conversationKey } = decision.record
    const existing = this.o.store.getBinding(conversationKey)
    await this.o.store.upsertBinding({
      conversationKey,
      appScope: buildAppScope(applicationId),
      channelId: msg.channel_id,
      chatType,
      allowedVia: decision.allowedVia,
      targetBot,
      lastRequestId: requestId,
      lastMessageId: msg.id,
      createdAt: existing?.createdAt ?? createdAt,
      updatedAt: createdAt
    })
    this.o.onChanged()

    const rest = this.o.getRest()
    if (rest) {
      const reacted = await rest.addReaction(msg.channel_id, msg.id, WORKING_EMOJI).then(
        () => true,
        (err) => (this.o.log(`reaction failed for ${requestId}: ${errorText(err)}`), false)
      )
      const progressMessageId = await rest
        .sendMessage(msg.channel_id, renderProgress({ stage: 'received', botName: targetBot, requestId }), msg.id)
        .catch((err) => (this.o.log(`progress message failed for ${requestId}: ${errorText(err)}`), undefined))
      await this.o.store.updateRequest(requestId, (cur) => ({ ...cur, reacted, progressMessageId }))
    }

    const dispatchRes = await this.o.getDispatcher().dispatch(
      {
        request_id: requestId,
        conversation_key: conversationKey,
        chat_type: chatType,
        message_id: msg.id,
        thread_id: parentChannelId ? msg.channel_id : undefined,
        sender_name: senderName,
        target_bot: targetBot,
        text: decision.promptText,
        received_at: new Date(createdAt).toISOString()
      },
      { webhookUrl: decision.webhookUrl }
    )
    if (!dispatchRes.accepted) {
      await this.transitionTerminal(requestId, 'failed', { errorMessage: dispatchRes.error ?? 'Dispatch to Orca Bot failed' }, false)
      return { handled: true, reason: 'dispatch_failed', requestId }
    }

    // The bot may have settled (or be settling) the request before the webhook answered.
    let open = false
    const updated = await this.o.store.updateRequest(requestId, (cur) => {
      open = !cur.outcome && cur.status !== 'posted' && !this.settling.has(requestId)
      return open ? { ...cur, status: 'dispatched', dispatchedAt: this.now, updatedAt: this.now } : cur
    })
    if (updated && open && !this.settling.has(requestId)) {
      this.scheduleTimeout(requestId, updated.deadlineAt - this.now)
      await this.editProgress(updated, 'processing')
    }
    this.o.onChanged()
    return { handled: true, reason: 'dispatched', requestId }
  }

  private async editProgress(record: BridgeRequestRecord, stage: ProgressStage): Promise<boolean> {
    const rest = this.o.getRest()
    if (!rest || !record.progressMessageId) return false
    const content = renderProgress({
      stage,
      botName: record.targetBot,
      requestId: record.requestId,
      progressHistory: record.progressHistory,
      errorMessage: record.errorMessage
    })
    try {
      await rest.editMessage(record.channelId, record.progressMessageId, content)
      return true
    } catch (err) {
      this.o.log(`edit progress failed for ${record.requestId}: ${errorText(err)}`)
      return false
    }
  }

  private settledMessage(r: BridgeRequestRecord): CallbackOutcome {
    return {
      ok: false,
      code: 'already_settled',
      message: `Request ${r.requestId} is already settled (${r.outcome ?? r.status}); send follow-ups with discord_bridge_notify(conversation_key, text).`
    }
  }

  async handleBotProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome> {
    await this.o.store.load()
    const existing = this.o.store.getRequest(input.requestId)
    if (!existing || existing.kind === 'notify') {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${input.requestId}` }
    }
    if (existing.status === 'posted' || existing.outcome) return this.settledMessage(existing)
    const at = this.now
    const updated = await this.o.store.updateRequest(input.requestId, (cur) => ({
      ...cur,
      status: 'dispatched',
      progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }],
      updatedAt: at
    }))
    if (updated) await this.editProgress(updated, 'processing')
    this.o.onChanged()
    return { ok: true }
  }

  async handleBotComplete(input: { requestId: string; answer: string }): Promise<CallbackOutcome> {
    return this.handleBotResult(input.requestId, 'completed', { finalAnswer: input.answer })
  }

  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    return this.handleBotResult(input.requestId, 'failed', { errorMessage: input.error })
  }

  private async handleBotResult(
    requestId: string,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    await this.o.store.load()
    const existing = this.o.store.getRequest(requestId)
    if (!existing || existing.kind === 'notify') {
      return { ok: false, code: 'not_found', message: `Unknown request_id: ${requestId}` }
    }
    if (this.settling.has(requestId)) {
      return { ok: false, code: 'unavailable', message: `Another result for ${requestId} is being posted right now; retry in a few seconds if yours did not appear.` }
    }
    if (existing.outcome === 'timeout' && !existing.deliveredLate) return this.deliverLateResult(existing, outcome, detail)
    if (existing.status === 'posted' || existing.outcome) return this.settledMessage(existing)
    const error = await this.transitionTerminal(requestId, outcome, detail, true)
    return error ? { ok: false, code: 'delivery_failed', message: `Posting to Discord failed, nothing was recorded; call again to retry: ${error}` } : { ok: true }
  }

  async handleTimeout(requestId: string): Promise<boolean> {
    await this.o.store.load()
    const existing = this.o.store.getRequest(requestId)
    if (!existing || existing.status === 'posted' || existing.outcome || this.settling.has(requestId)) return false
    await this.transitionTerminal(
      requestId,
      'timeout',
      {
        errorMessage: `等了 ${this.o.getSettings().requestTimeoutSec} 秒，${existing.targetBot} 沒有回覆。請到 Orca 查看這次 run；bot 之後若送回結果，會以新訊息發在這裡。`
      },
      false
    )
    return true
  }

  /**
   * Proactive Bot -> Discord push bound only to `conversation_key`, usable after complete, timeout
   * or restart. The target is re-checked against the Owner DM and the channel allowlist each time.
   */
  async handleBotNotify(input: { conversationKey: string; text: string }): Promise<CallbackOutcome> {
    await this.o.store.load()
    const binding = this.o.store.getBinding(input.conversationKey)
    if (!binding) {
      return { ok: false, code: 'not_found', message: 'Unknown conversation_key; use one from a Discord webhook payload.' }
    }
    const decision = this.evaluateNotifyTarget(binding)
    if (!decision.allowed) {
      this.o.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
      return { ok: false, code: 'forbidden', message: decision.message }
    }
    const rest = this.o.getRest()
    if (!rest) return { ok: false, code: 'unavailable', message: 'Discord is not connected; reconnect the bridge in Orca and retry.' }

    const notifyId = `ntf_${randomUUID()}`
    let errorMessage: string | undefined
    try {
      await this.postChunks(rest, binding.channelId, input.text)
    } catch (err) {
      errorMessage = errorText(err)
    }
    const at = this.now
    await this.o.store.saveRequest({
      requestId: notifyId,
      kind: 'notify',
      messageId: binding.lastMessageId,
      channelId: binding.channelId,
      chatType: binding.chatType,
      conversationKey: binding.conversationKey,
      authorId: '',
      senderName: binding.targetBot,
      rawText: input.text,
      promptText: input.text,
      targetBot: binding.targetBot,
      status: 'posted',
      outcome: errorMessage ? 'failed' : 'completed',
      progressHistory: [],
      errorMessage,
      createdAt: at,
      updatedAt: at,
      postedAt: at,
      deadlineAt: at
    })
    if (!errorMessage) await this.o.store.upsertBinding({ ...binding, updatedAt: at })
    this.o.onChanged()
    if (errorMessage) {
      this.o.log(`notify ${notifyId} failed: ${errorMessage}`)
      return { ok: false, code: 'delivery_failed', message: `Discord rejected the message: ${errorMessage}`, notify_id: notifyId }
    }
    return { ok: true, delivery: 'new_message', notify_id: notifyId }
  }

  private evaluateNotifyTarget(target: Pick<ConversationBinding, 'channelId' | 'chatType' | 'appScope' | 'allowedVia'>) {
    return evaluateNotifyTarget(target, {
      ownerState: this.o.store.getOwnerState(),
      allowedChannelIds: parseAllowedChannelIds(this.o.getSettings().allowedChannelIds),
      appScope: buildAppScope(this.o.getIdentity().applicationId ?? '')
    })
  }

  /**
   * complete/fail after a timeout: post the result to the original conversation as new messages
   * (same guard as notify) instead of dropping it. Delivered once.
   */
  private async deliverLateResult(
    existing: BridgeRequestRecord,
    outcome: 'completed' | 'failed',
    detail: { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    const requestId = existing.requestId
    const rest = this.o.getRest()
    if (!rest) {
      return { ok: false, code: 'unavailable', message: `Request ${requestId} timed out and Discord is not connected; retry after reconnecting.` }
    }
    const binding = this.o.store.getBinding(existing.conversationKey)
    const decision = this.evaluateNotifyTarget(
      binding ?? { channelId: existing.channelId, chatType: existing.chatType, appScope: '', allowedVia: undefined }
    )
    if (!decision.allowed) {
      return { ok: false, code: 'forbidden', message: `Request ${requestId} timed out and its conversation can no longer receive messages: ${decision.message}` }
    }

    this.settling.add(requestId)
    try {
      const body =
        outcome === 'completed'
          ? detail.finalAnswer ?? ''
          : `❌ ${existing.targetBot} 回報失敗：${detail.errorMessage ?? '未知錯誤'}`
      try {
        await this.postChunks(rest, existing.channelId, `-# 這個請求先前已逾時，以下是 bot 之後送回的結果。\n${body}`, existing.messageId)
      } catch (err) {
        return { ok: false, code: 'delivery_failed', message: `Posting the late result to Discord failed: ${errorText(err)}` }
      }
      const at = this.now
      await this.o.store.updateRequest(requestId, (cur) => ({
        ...cur,
        status: 'posted',
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
        deliveredLate: true,
        completedAt: at,
        postedAt: at,
        updatedAt: at
      }))
      this.o.onChanged()
      return {
        ok: true,
        delivery: 'new_message',
        message: `Request ${requestId} had already timed out; the result was posted to the original Discord conversation as a new message.`
      }
    } finally {
      this.settling.delete(requestId)
    }
  }

  /**
   * Posts the outcome to Discord, then persists it as posted. The caller checks the stored state in
   * the same tick, so the claim below is atomic with that check. When `retryable` and nothing could
   * be posted, the request stays open (timeout re-armed) so the bot's next call can deliver it.
   * Returns the Discord error, if posting failed.
   */
  private async transitionTerminal(
    requestId: string,
    outcome: 'completed' | 'failed' | 'timeout',
    detail: { finalAnswer?: string; errorMessage?: string },
    retryable: boolean
  ): Promise<string | undefined> {
    const cur = this.o.store.getRequest(requestId)
    const pendingTimeout = cur?.status === 'timeout'
    if (!cur || cur.status === 'posted' || (cur.outcome && !pendingTimeout) || this.settling.has(requestId)) return undefined
    this.settling.add(requestId)
    this.clearTimer(requestId)
    try {
      const staged: BridgeRequestRecord = {
        ...cur,
        status: outcome,
        outcome,
        finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
        errorMessage: detail.errorMessage ?? cur.errorMessage,
        completedAt: cur.completedAt ?? this.now
      }

      const rest = this.o.getRest()
      let deliveryError = rest ? undefined : 'Discord is not connected'
      if (rest) {
        const edited = await this.editProgress(staged, outcome)
        try {
          if (outcome === 'completed') {
            await this.postChunks(rest, staged.channelId, staged.finalAnswer ?? '', staged.messageId)
          } else if (!edited) {
            await rest.sendMessage(
              staged.channelId,
              renderProgress({ stage: outcome, botName: staged.targetBot, requestId, errorMessage: staged.errorMessage }),
              staged.messageId
            )
          }
        } catch (err) {
          deliveryError = errorText(err)
        }
      }
      if (deliveryError) this.o.log(`posting ${outcome} for ${requestId} failed: ${deliveryError}`)
      if (deliveryError && retryable) {
        this.scheduleTimeout(requestId, cur.deadlineAt - this.now)
        return deliveryError
      }

      // A timeout notice that never reached Discord keeps status 'timeout' for deliverPendingTimeouts;
      // the stored outcome already routes a later bot result to deliverLateResult.
      const unsent = outcome === 'timeout' && deliveryError !== undefined
      if (rest && staged.reacted && !unsent) {
        await rest.removeOwnReaction(staged.channelId, staged.messageId, WORKING_EMOJI).catch(() => undefined)
      }
      if (rest && outcome === 'completed' && !deliveryError) {
        await rest.addReaction(staged.channelId, staged.messageId, DONE_EMOJI).catch(() => undefined)
      }

      const postedAt = this.now
      await this.o.store.updateRequest(requestId, (latest) => ({
        ...latest,
        status: unsent ? 'timeout' : 'posted',
        outcome,
        finalAnswer: staged.finalAnswer,
        errorMessage: staged.errorMessage,
        completedAt: staged.completedAt,
        postedAt: unsent ? undefined : postedAt,
        updatedAt: postedAt
      }))
      if (outcome !== 'completed' && !pendingTimeout) {
        this.o.onNotify?.(
          `Discord Bot 請求${outcome === 'timeout' ? '逾時' : '失敗'}`,
          `${requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140)
        )
      }
      this.o.onChanged()
      return deliveryError
    } finally {
      this.settling.delete(requestId)
    }
  }
}
