// Pairing and owner rules adapted from aliuda/orca-lark-bot (MIT) src/guard.ts; see NOTICE.
import { createHash, randomInt } from 'node:crypto'
import type { DiscordMessagePayload } from './discord/gateway'
import { findBotRouteByName } from './routes'
import type { BotRouteEntry, ConversationBinding, OwnerPairingState, PendingPairingCode } from './types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

/**
 * Agents an Orca bot automation can run (`--agent`). `/new <one of these>` without a configured
 * route is refused instead of falling through to the default webhook as plain text.
 */
export const KNOWN_HARNESSES = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'omp', 'pi']

/** Discord message types a person types: DEFAULT and REPLY. Everything else is a system message. */
const USER_MESSAGE_TYPES = new Set([0, 19])

export function generatePairingCode(now: number): PendingPairingCode {
  return {
    code: String(randomInt(100000, 1000000)),
    createdAt: now,
    expiresAt: now + PAIRING_TTL_MS,
    attempts: 0,
    maxAttempts: PAIRING_MAX_ATTEMPTS
  }
}

export function parseAllowedChannelIds(raw: string): string[] {
  return Array.from(new Set(raw.split(/[\s,;]+/).filter((s) => s.length > 0)))
}

/** Removes this bot's `<@id>` / `<@!id>` mentions wherever they appear. */
export function stripBotMentions(text: string, botUserId?: string): string {
  if (!botUserId || !/^\d+$/.test(botUserId)) return text.trim()
  return text.replace(new RegExp(`<@!?${botUserId}>`, 'g'), ' ').replace(/[ \t]+/g, ' ').trim()
}

export function isPairCommand(text: string): boolean {
  return /^\/pair(?=$|\s)/i.test(text.trim())
}

/** `/pair 123456` or a bare `123456`. */
export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  const cmd = /^\/pair\s+(\d{6})$/i.exec(clean)
  if (cmd) return cmd[1]
  return /^\d{6}$/.test(clean) ? clean : null
}

export function buildAppScope(applicationId: string): string {
  return `discord|${applicationId || 'unknown-app'}`
}

/**
 * Opaque, restart-stable `conversation_key`: SHA-256 of app id, route, guild (or DM) and the
 * channel or thread id. The Bot never sees a Discord id through it.
 */
export function buildConversationKey(params: {
  applicationId: string
  targetBot: string
  guildId?: string
  channelId: string
}): string {
  const digest = createHash('sha256')
    .update(
      `${buildAppScope(params.applicationId)}|${params.targetBot.trim().toLowerCase()}|${params.guildId ?? 'dm'}|${params.channelId}`
    )
    .digest('hex')
    .slice(0, 32)
  return `conv_${digest}`
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'channel_not_allowed' | 'app_changed'; message: string }

/**
 * Re-checks at send time that a stored conversation may still receive Bot-initiated messages
 * (`discord_bridge_notify`, late complete/fail): the paired Owner's DM, or a channel still in the
 * allowlist, under the Discord app currently connected.
 */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'channelId' | 'chatType' | 'appScope' | 'allowedVia'>,
  ctx: { ownerState: OwnerPairingState; allowedChannelIds: readonly string[]; appScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerUserId) {
    return { allowed: false, reason: 'owner_unpaired', message: 'No Owner is paired; proactive messages are disabled.' }
  }
  if (target.appScope !== ctx.appScope) {
    return {
      allowed: false,
      reason: 'app_changed',
      message: 'This conversation belongs to a previously connected Discord app and can no longer be messaged.'
    }
  }
  if (target.chatType === 'dm') {
    if (target.channelId !== ctx.ownerState.ownerDmChannelId) {
      return { allowed: false, reason: 'not_owner_dm', message: "This DM is not the paired Owner's DM." }
    }
    return { allowed: true }
  }
  if (!target.allowedVia || !ctx.allowedChannelIds.includes(target.allowedVia)) {
    return { allowed: false, reason: 'channel_not_allowed', message: 'This channel is no longer in the allowlist.' }
  }
  return { allowed: true }
}

export type GuardDecision =
  | { action: 'dispatch'; targetBot: string; webhookUrl: string; promptText: string; allowedVia?: string }
  | { action: 'pair_success'; nextOwnerState: OwnerPairingState; replyText: string }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason:
        | 'pairing_required'
        | 'pairing_invalid'
        | 'pairing_expired'
        | 'pairing_locked'
        | 'already_paired'
        | 'unauthorized_sender'
        | 'empty_prompt'
        | 'unknown_harness'
    }
  | { action: 'ignore'; reason: 'non_user_sender' | 'system_message' | 'not_mentioned' | 'channel_not_allowed' | 'pair_in_guild' }

export interface GuardContext {
  ownerState: OwnerPairingState
  allowedChannelIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  /** From READY; without it nothing in a guild can count as an @mention, so guilds fail closed. */
  botUserId?: string
  /** false: the Owner's unmentioned messages in allowlisted channels pass too. */
  requireMention: boolean
  /** Parent channel when the message is in a thread (resolved by the engine only when needed). */
  parentChannelId?: string
  now: number
}

function evaluatePairing(msg: DiscordMessagePayload, text: string, ownerState: OwnerPairingState, now: number): GuardDecision {
  const attempt = extractPairingAttempt(text)
  const pending = ownerState.pendingCode
  if (!attempt) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText: '這個 Orca bot 還沒配對 owner。請在 Orca 的「Discord Bot」面板產生配對碼，再在這裡傳 `/pair <6 位數配對碼>`。'
    }
  }
  if (!pending) {
    return {
      action: 'reply_only',
      reason: 'pairing_required',
      replyText: '目前沒有有效的配對碼。請先在 Orca 的「Discord Bot」面板產生新的配對碼。'
    }
  }
  if (now > pending.expiresAt) {
    return {
      action: 'reply_only',
      reason: 'pairing_expired',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: '配對碼已過期（10 分鐘內有效）。請在 Orca 面板重新產生。'
    }
  }
  if (attempt === pending.code) {
    return {
      action: 'pair_success',
      nextOwnerState: { ownerUserId: msg.author.id, ownerDmChannelId: msg.channel_id, pairedAt: now },
      replyText: '配對成功。你現在是這個 Orca bot 唯一的 owner，可以直接在這裡傳訊息，或在白名單頻道 @我。'
    }
  }
  const attempts = pending.attempts + 1
  if (attempts >= pending.maxAttempts) {
    return {
      action: 'reply_only',
      reason: 'pairing_locked',
      nextOwnerState: { ...ownerState, pendingCode: undefined },
      replyText: `配對碼錯了 ${pending.maxAttempts} 次，這組已作廢。請在 Orca 面板重新產生。`
    }
  }
  return {
    action: 'reply_only',
    reason: 'pairing_invalid',
    nextOwnerState: { ...ownerState, pendingCode: { ...pending, attempts } },
    replyText: `配對碼不對（還剩 ${pending.maxAttempts - attempts} 次）。`
  }
}

/**
 * `/new <harness> <text>` picks the route named `<harness>`; `/new <text>`, `/ask <text>` and plain
 * text go to the default route. A known harness name without a route is refused, never sent on.
 */
export function parseCommand(
  text: string,
  defaultRoute: BotRouteEntry,
  routes: readonly BotRouteEntry[]
): { route: BotRouteEntry; prompt: string } | { unknownHarness: string } {
  const cmd = /^\/(new|ask)(?=$|\s)\s*([\s\S]*)$/i.exec(text)
  if (!cmd) return { route: defaultRoute, prompt: text.trim() }
  const rest = cmd[2].trim()
  if (cmd[1].toLowerCase() === 'new') {
    const head = /^(\S+)\s*([\s\S]*)$/.exec(rest)
    if (head) {
      const route = findBotRouteByName(routes, head[1])
      if (route) return { route, prompt: head[2].trim() }
      if (KNOWN_HARNESSES.includes(head[1].toLowerCase())) return { unknownHarness: head[1] }
    }
  }
  return { route: defaultRoute, prompt: rest }
}

function routeOrReply(text: string, ctx: GuardContext, allowedVia?: string): GuardDecision {
  const parsed = parseCommand(text, ctx.defaultRoute, ctx.routes)
  if ('unknownHarness' in parsed) {
    const names = ctx.routes.filter((r) => r.webhookUrl.trim()).map((r) => `\`${r.name}\``)
    return {
      action: 'reply_only',
      reason: 'unknown_harness',
      replyText: `沒有名為 \`${parsed.unknownHarness}\` 的 harness 路由。可用的有：${names.join('、') || '（尚未設定任何 webhook）'}。`
    }
  }
  if (!parsed.prompt) {
    return {
      action: 'reply_only',
      reason: 'empty_prompt',
      replyText: '請附上文字內容。這個 bridge 只轉送純文字，附件不會交給 bot。'
    }
  }
  return {
    action: 'dispatch',
    targetBot: parsed.route.name,
    webhookUrl: parsed.route.webhookUrl,
    promptText: parsed.prompt,
    allowedVia
  }
}

/**
 * Access rules: ignore bots and system messages; DMs need the paired Owner (unpaired DMs only
 * accept `/pair`); guild messages need an @mention of this bot (unless `requireMention` is off),
 * an allowlisted channel (or thread parent) and the Owner as author.
 */
export function evaluateIncomingMessage(msg: DiscordMessagePayload, ctx: GuardContext): GuardDecision {
  if (msg.author.bot || msg.webhook_id || msg.author.id === ctx.botUserId) {
    return { action: 'ignore', reason: 'non_user_sender' }
  }
  if (!USER_MESSAGE_TYPES.has(msg.type)) return { action: 'ignore', reason: 'system_message' }

  const { ownerState, now } = ctx
  const text = stripBotMentions(msg.content ?? '', ctx.botUserId)

  if (!msg.guild_id) {
    if (!ownerState.ownerUserId) return evaluatePairing(msg, text, ownerState, now)
    if (msg.author.id !== ownerState.ownerUserId) {
      if (isPairCommand(text) && ownerState.pendingCode) return evaluatePairing(msg, text, ownerState, now)
      return {
        action: 'reply_only',
        reason: 'unauthorized_sender',
        replyText: '這個 Orca bot 已經有 owner，你的訊息不會喚醒 bot。'
      }
    }
    if (isPairCommand(text)) {
      return {
        action: 'reply_only',
        reason: 'already_paired',
        replyText: '你已經是 owner，直接傳訊息即可。要換人請在 Orca 面板撤銷配對。'
      }
    }
    return routeOrReply(text, ctx)
  }

  // Pairing is DM-only; a code typed in a channel must not reach the bot as a prompt.
  if (isPairCommand(text)) return { action: 'ignore', reason: 'pair_in_guild' }
  const mentioned = Boolean(ctx.botUserId && (msg.mentions ?? []).some((m) => m.id === ctx.botUserId))
  if (!ctx.botUserId || (!mentioned && ctx.requireMention)) {
    return { action: 'ignore', reason: 'not_mentioned' }
  }
  const allowedVia = [msg.channel_id, ctx.parentChannelId].find((id) => id && ctx.allowedChannelIds.includes(id))
  if (!allowedVia) return { action: 'ignore', reason: 'channel_not_allowed' }
  if (!ownerState.ownerUserId || msg.author.id !== ownerState.ownerUserId) {
    // Others' chatter in a mention-free channel is not addressed to the bot; refusing it would answer everyone.
    if (!mentioned) return { action: 'ignore', reason: 'not_mentioned' }
    return {
      action: 'reply_only',
      reason: 'unauthorized_sender',
      replyText: '只有配對過的 owner 能在這個頻道叫這個 Orca bot。'
    }
  }
  return routeOrReply(text, ctx, allowedVia)
}
