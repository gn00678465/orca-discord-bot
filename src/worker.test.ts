import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { BridgeEngine } from './bridge-engine'
import type { BotDispatchOptions, BotDispatchPayload } from './bot/webhook-dispatcher'
import { DiscordGateway, type GatewayOptions } from './discord/gateway'
import {
  ALLOWED_CHANNEL,
  APP_ID,
  BOT_ID,
  DM_CHANNEL,
  FakeTimers,
  guildMessage,
  makeMessage,
  MockDiscordRest,
  MockSocket,
  OWNER_ID,
  snowflakeAt,
  THREAD_IN_ALLOWED
} from './mock-discord'
import { BridgeStore, EDIT_WINDOW_MS, STORAGE_KEYS } from './store'
import type { BridgeRequestRecord } from './types'
import * as main from './worker'
import { getActiveBridgeController, SECRET_BOT_TOKEN, setWorkerTestOverrides } from './worker'

const SESSION = { sessionId: 'sess_1', resumeUrl: 'wss://resume.example', seq: 7, botUserId: BOT_ID, applicationId: APP_ID }

function setup(
  options: {
    now?: () => number
    timers?: FakeTimers
    dispatchStatus?: () => boolean
    beforeDispatchReturns?: (payload: BotDispatchPayload) => Promise<void>
    bridgeScriptPath?: string | null
  } = {}
) {
  const rest = new MockDiscordRest()
  const dispatched: Array<{ payload: BotDispatchPayload; webhookUrl?: string }> = []
  const gatewayOptions: GatewayOptions[] = []
  const sockets: MockSocket[] = []
  setWorkerTestOverrides({
    createRest: () => rest,
    createGateway: (opts) => {
      gatewayOptions.push(opts)
      return new DiscordGateway({
        ...opts,
        timers: new FakeTimers(),
        createSocket: (url) => {
          const s = new MockSocket(url)
          sockets.push(s)
          return s
        }
      })
    },
    createDispatcher: () => ({
      async dispatch(payload: BotDispatchPayload, opts?: BotDispatchOptions) {
        dispatched.push({ payload, webhookUrl: opts?.webhookUrl })
        await options.beforeDispatchReturns?.(payload)
        return options.dispatchStatus?.() === false
          ? { accepted: false, error: 'Orca Webhook 回傳 HTTP 503（已嘗試 3 次）' }
          : { accepted: true, statusCode: 200 }
      }
    }),
    startCallbackServer: false,
    bridgeScriptPath: options.bridgeScriptPath ?? null,
    now: options.now,
    timers: options.timers
  })
  return { rest, dispatched, gatewayOptions, sockets }
}

function host(storage: Record<string, unknown> = {}) {
  return mockHost({
    settings: {
      targetBot: 'Tars',
      webhookUrl: 'https://hooks.example/default',
      botRoutes: 'codex=https://hooks.example/codex',
      allowedChannelIds: ALLOWED_CHANNEL,
      requestTimeoutSec: 600,
      autoConnect: true
    },
    secrets: { [SECRET_BOT_TOKEN]: 'test-token' },
    storage: {
      [STORAGE_KEYS.gateway]: SESSION,
      [STORAGE_KEYS.owner]: { ownerUserId: OWNER_ID, ownerDmChannelId: DM_CHANNEL, pairedAt: 1 },
      ...storage
    } as never
  })
}

afterEach(async () => {
  await main.deactivate()
  setWorkerTestOverrides(null)
})

test('worker restart resumes the stored Gateway session instead of identifying', async () => {
  const t = setup()
  const h = host()
  await mountWorker(main, { host: h })
  assert.equal(t.gatewayOptions[0].session?.sessionId, 'sess_1')
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(t.sockets[0].sent[0].op, 6, 'RESUME, not IDENTIFY')
  t.sockets[0].receive({ op: 0, t: 'RESUMED', s: 9 })

  await main.deactivate()
  assert.equal(t.sockets[0].closedWith, 4000)
  const persisted = h.data().storage[STORAGE_KEYS.gateway] as { sessionId: string; seq: number }
  assert.equal(persisted.sessionId, 'sess_1')
  assert.equal(persisted.seq, 9)

  // Second activation on the same storage: RESUME again with the newer seq.
  await mountWorker(main, { host: h })
  t.sockets[1].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.deepEqual(t.sockets[1].sent[0], { op: 6, d: { token: 'test-token', session_id: 'sess_1', seq: 9 } })
})

test('worker still starts when the MCP script copy fails and the snapshot shows why', async () => {
  // A directory at the target makes the rename fail, like a locked file on Windows.
  const target = join(tmpdir(), `orca-discord-bridge-locked-${process.pid}-${Date.now()}`)
  await mkdir(target, { recursive: true })
  setup({ bridgeScriptPath: target })
  await mountWorker(main, { host: host() })
  const script = getActiveBridgeController()?.getSnapshot().bridgeScript
  assert.equal(script?.path, target)
  assert.ok(script?.error)
})

test('a seq skipped by the persist throttle is written when the window ends; stop leaves no timer', async () => {
  let now = 1_800_000_000_000
  const timers = new FakeTimers()
  const t = setup({ now: () => now, timers })
  const h = host()
  await mountWorker(main, { host: h })
  const storedSeq = () => (h.data().storage[STORAGE_KEYS.gateway] as { seq: number }).seq
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
  const pending = () => (timers as unknown as { pending: Map<number, unknown> }).pending.size

  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  t.sockets[0].receive({ op: 0, t: 'RESUMED', s: 9 })
  await flush()
  assert.equal(storedSeq(), 9)

  now += 1_000
  timers.advance(1_000)
  t.sockets[0].receive({ op: 0, t: 'TYPING_START', s: 10, d: {} })
  t.sockets[0].receive({ op: 0, t: 'TYPING_START', s: 11, d: {} })
  await flush()
  assert.equal(storedSeq(), 9, 'throttled')
  assert.equal(pending(), 1)

  now += 4_000
  timers.advance(4_000)
  await flush()
  assert.equal(storedSeq(), 11)
  assert.equal(pending(), 0)

  now += 1_000
  timers.advance(1_000)
  t.sockets[0].receive({ op: 0, t: 'TYPING_START', s: 12, d: {} })
  assert.equal(pending(), 1)
  await main.deactivate()
  assert.equal(pending(), 0)
  assert.equal(storedSeq(), 12)
})

test('duplicate Gateway delivery reaches the webhook once; reply chunks stay under 2000', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const msg = guildMessage('/new codex review the diff')

  const first = await engine.handleIncomingMessage(msg)
  const replay = await engine.handleIncomingMessage({ ...msg })
  assert.equal(first.reason, 'dispatched')
  assert.equal(replay.reason, 'duplicate_message')
  assert.equal(t.dispatched.length, 1)
  const { payload, webhookUrl } = t.dispatched[0]
  assert.equal(webhookUrl, 'https://hooks.example/codex')
  assert.equal(payload.target_bot, 'codex')
  assert.equal(payload.text, 'review the diff')
  assert.equal(payload.chat_type, 'guild')
  assert.match(payload.conversation_key, /^conv_[0-9a-f]{32}$/)
  assert.equal(JSON.stringify(payload).includes('test-token'), false)
  assert.equal(JSON.stringify(payload).includes(ALLOWED_CHANNEL), false)

  // ⏳ reaction and a progress message replying to the original.
  assert.deepEqual(t.rest.reactions[0], { op: 'add', messageId: msg.id, emoji: '⏳' })
  assert.equal(t.rest.sent[0].replyTo, msg.id)

  const answer = Array.from({ length: 60 }, (_, i) => `line ${i} ${'z'.repeat(80)}`).join('\n')
  const res = await engine.handleBotComplete({ requestId: payload.request_id, answer })
  assert.equal(res.ok, true)
  const replies = t.rest.sent.slice(1)
  assert.ok(replies.length >= 3)
  for (const r of replies) {
    assert.ok(r.content.length <= 2000)
    assert.equal(r.channelId, ALLOWED_CHANNEL)
  }
  assert.equal(replies[0].replyTo, msg.id)
  assert.equal(replies.map((r) => r.content).join('\n'), answer)
  assert.deepEqual(t.rest.reactions.slice(1), [
    { op: 'remove', messageId: msg.id, emoji: '⏳' },
    { op: 'add', messageId: msg.id, emoji: '✅' }
  ])
  assert.equal((await engine.handleBotComplete({ requestId: payload.request_id, answer: 'again' })).code, 'already_settled')
})

test('unknown harness and unpaired senders never reach the webhook', async () => {
  const t = setup()
  await mountWorker(main, { host: host({ [STORAGE_KEYS.owner]: {} }) })
  const engine = getActiveBridgeController()!.engine
  await engine.handleIncomingMessage(makeMessage({ content: 'please run' }))
  assert.equal(t.dispatched.length, 0)
  assert.match(t.rest.sent[0].content, /配對/)

  const { code } = await engine.createPairingCode()
  await engine.handleIncomingMessage(makeMessage({ content: `/pair ${code}` }))
  assert.equal(t.dispatched.length, 0)
  await engine.handleIncomingMessage(makeMessage({ content: '/new grok hi' }))
  assert.equal(t.dispatched.length, 0)
  assert.match(t.rest.sent.at(-1)!.content, /`Tars`、`codex`/)
  await engine.handleIncomingMessage(makeMessage({ content: '/ask hi' }))
  assert.equal(t.dispatched.length, 1)
  assert.equal(t.dispatched[0].webhookUrl, 'https://hooks.example/default')
})

test('thread under an allowlisted channel is resolved through REST and dispatched', async () => {
  const t = setup()
  t.rest.channels.set(THREAD_IN_ALLOWED, { id: THREAD_IN_ALLOWED, type: 11, parent_id: ALLOWED_CHANNEL })
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const res = await engine.handleIncomingMessage(guildMessage('in thread', { channel_id: THREAD_IN_ALLOWED }))
  assert.equal(res.reason, 'dispatched')
  assert.equal(t.dispatched[0].payload.thread_id, THREAD_IN_ALLOWED)
  // Unmentioned chatter costs no REST call and no storage write.
  const quiet = await engine.handleIncomingMessage(guildMessage('x', { content: 'x', mentions: [], channel_id: '999999999999999999' }))
  assert.equal(quiet.reason, 'not_mentioned')
})

test('timeout is announced in place and a late result arrives as a new message', async () => {
  let now = 1_800_000_000_000
  const t = setup({ now: () => now })
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const msg = makeMessage({ content: 'long job' })
  await engine.handleIncomingMessage(msg)
  const requestId = t.dispatched[0].payload.request_id
  const progressId = t.rest.sent[0].id

  now += 601_000
  assert.equal(await engine.handleTimeout(requestId), true)
  assert.match(t.rest.edits.at(-1)!.content, /逾時/)
  assert.equal(t.rest.edits.at(-1)!.messageId, progressId)
  const sentBefore = t.rest.sent.length

  const late = await engine.handleBotComplete({ requestId, answer: 'finally done' })
  assert.equal(late.ok, true)
  assert.equal(late.delivery, 'new_message')
  const lateMsg = t.rest.sent[sentBefore]
  assert.match(lateMsg.content, /finally done/)
  assert.equal(lateMsg.channelId, DM_CHANNEL)
  assert.equal(lateMsg.replyTo, msg.id)
  assert.equal((await engine.handleBotComplete({ requestId, answer: 'twice' })).code, 'already_settled')
})

test('webhook failure is reported in Discord without the webhook URL', async () => {
  const t = setup({ dispatchStatus: () => false })
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  await engine.handleIncomingMessage(makeMessage({ content: 'x' }))
  const shown = [...t.rest.sent.map((m) => m.content), ...t.rest.edits.map((m) => m.content)].join('\n')
  assert.match(shown, /HTTP 503/)
  assert.equal(shown.includes('hooks.example'), false)
})

test('notify reaches the owner DM by conversation_key and refuses a de-listed channel', async () => {
  const t = setup()
  const h = host()
  await mountWorker(main, { host: h })
  const engine = getActiveBridgeController()!.engine
  await engine.handleIncomingMessage(makeMessage({ content: 'dm job' }))
  await engine.handleIncomingMessage(guildMessage('channel job'))
  const [dm, guild] = t.dispatched.map((d) => d.payload.conversation_key)

  const ok = await engine.handleBotNotify({ conversationKey: dm, text: 'async result' })
  assert.equal(ok.ok, true)
  assert.equal(t.rest.sent.at(-1)!.channelId, DM_CHANNEL)

  assert.equal((await engine.handleBotNotify({ conversationKey: 'conv_missing', text: 'x' })).code, 'not_found')

  // Restart with the channel removed from the allowlist: the stored conversation is unreachable.
  await main.deactivate()
  const delisted = mockHost({
    settings: { targetBot: 'Tars', webhookUrl: 'https://hooks.example/default', allowedChannelIds: '' },
    secrets: { [SECRET_BOT_TOKEN]: 'test-token' },
    storage: h.data().storage as never
  })
  await mountWorker(main, { host: delisted })
  const denied = await getActiveBridgeController()!.engine.handleBotNotify({ conversationKey: guild, text: 'x' })
  assert.equal(denied.code, 'forbidden')
  assert.equal((await getActiveBridgeController()!.engine.handleBotNotify({ conversationKey: dm, text: 'y' })).ok, true)
})

function wrongCode(code: string): string {
  return code === '000000' ? '111111' : '000000'
}

test('concurrent /pair attempts all count and the fifth voids the code', async () => {
  setup()
  const h = host({ [STORAGE_KEYS.owner]: {} })
  await mountWorker(main, { host: h })
  const engine = getActiveBridgeController()!.engine
  const { code } = await engine.createPairingCode()
  const pair = (c: string) => engine.handleIncomingMessage(makeMessage({ content: `/pair ${c}` }))
  const owner = () => h.data().storage[STORAGE_KEYS.owner] as { ownerUserId?: string; pendingCode?: { attempts: number } }

  await Promise.all([pair(wrongCode(code)), pair(wrongCode(code)), pair(wrongCode(code))])
  assert.equal(owner().pendingCode?.attempts, 3)

  const results = await Promise.all([pair(wrongCode(code)), pair(wrongCode(code)), pair(code)])
  assert.notEqual(results[2].reason, 'pair_success')
  assert.equal(owner().ownerUserId, undefined)
  assert.equal(owner().pendingCode, undefined)
  assert.notEqual((await pair(code)).reason, 'pair_success')
})

test('a result Discord rejected stays open and the retry posts it', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const controller = getActiveBridgeController()!
  const engine = controller.engine
  const msg = makeMessage({ content: 'job' })
  await engine.handleIncomingMessage(msg)
  const requestId = t.dispatched[0].payload.request_id

  const send = t.rest.sendMessage.bind(t.rest)
  t.rest.sendMessage = async () => {
    throw new Error('Discord 500')
  }
  const failed = await engine.handleBotComplete({ requestId, answer: 'the answer' })
  assert.equal(failed.code, 'delivery_failed')
  t.rest.sendMessage = send

  const rest = (controller as unknown as { rest: unknown }).rest
  ;(controller as unknown as { rest: unknown }).rest = null
  assert.equal((await engine.handleBotComplete({ requestId, answer: 'the answer' })).code, 'delivery_failed')
  ;(controller as unknown as { rest: unknown }).rest = rest

  assert.equal((await engine.handleBotComplete({ requestId, answer: 'the answer' })).ok, true)
  assert.equal(t.rest.sent.filter((m) => m.content === 'the answer').length, 1)
  assert.equal(controller.store.getRequest(requestId)?.status, 'posted')
  assert.equal((await engine.handleBotComplete({ requestId, answer: 'again' })).code, 'already_settled')
})

test('concurrent complete/complete and complete/timeout post one result', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  await engine.handleIncomingMessage(makeMessage({ content: 'a' }))
  await engine.handleIncomingMessage(makeMessage({ content: 'b' }))
  const [a, b] = t.dispatched.map((d) => d.payload.request_id)

  const both = await Promise.all([
    engine.handleBotComplete({ requestId: a, answer: 'answer A1' }),
    engine.handleBotComplete({ requestId: a, answer: 'answer A2' })
  ])
  assert.deepEqual(both.map((r) => r.ok), [true, false])
  assert.equal(t.rest.sent.filter((m) => m.content.startsWith('answer A')).length, 1)

  const [done, timedOut] = await Promise.all([engine.handleBotComplete({ requestId: b, answer: 'answer B' }), engine.handleTimeout(b)])
  assert.equal(done.ok, true)
  assert.equal(timedOut, false)
  assert.equal(t.rest.sent.filter((m) => m.content === 'answer B').length, 1)
  assert.equal([...t.rest.sent, ...t.rest.edits].some((m) => /逾時/.test(m.content)), false)
})

test('a callback that settles before the webhook answers is not overwritten', async () => {
  let engine: BridgeEngine | undefined
  const t = setup({
    beforeDispatchReturns: async (payload) => {
      assert.equal((await engine!.handleBotComplete({ requestId: payload.request_id, answer: 'fast answer' })).ok, true)
    }
  })
  await mountWorker(main, { host: host() })
  const controller = getActiveBridgeController()!
  engine = controller.engine
  const editsBefore = t.rest.edits.length
  const res = await controller.engine.handleIncomingMessage(makeMessage({ content: 'quick' }))
  assert.equal(res.reason, 'dispatched')
  const requestId = t.dispatched[0].payload.request_id

  const edits = t.rest.edits.slice(editsBefore)
  assert.ok(edits.length > 0)
  assert.equal(edits.some((e) => e.content.includes('處理中')), false)
  assert.equal(controller.store.getRequest(requestId)?.status, 'posted')
  assert.equal((controller.engine as unknown as { timers: Map<string, unknown> }).timers.size, 0)
})

test('a timeout that fired before REST existed is posted once after the Gateway connects', async () => {
  const t = setup()
  const msg = makeMessage({ content: 'restart job' })
  const requestId = 'req_expired'
  const h = host({
    [STORAGE_KEYS.requests]: [
      {
        requestId,
        messageId: msg.id,
        channelId: DM_CHANNEL,
        chatType: 'dm',
        conversationKey: 'conv_expired',
        authorId: OWNER_ID,
        rawText: 'restart job',
        promptText: 'restart job',
        targetBot: 'Tars',
        status: 'dispatched',
        progressHistory: [],
        createdAt: 1,
        updatedAt: 1,
        deadlineAt: 2
      }
    ],
    [STORAGE_KEYS.bindings]: [
      {
        conversationKey: 'conv_expired',
        appScope: `discord|${APP_ID}`,
        channelId: DM_CHANNEL,
        chatType: 'dm',
        targetBot: 'Tars',
        lastRequestId: requestId,
        lastMessageId: msg.id,
        createdAt: 1,
        updatedAt: 1
      }
    ]
  })
  await mountWorker(main, { host: h })
  const controller = getActiveBridgeController()!
  assert.equal(controller.store.getRequest(requestId)?.status, 'timeout', 'not posted while REST is missing')
  assert.equal(controller.store.getRequest(requestId)?.outcome, 'timeout')

  const timeoutNotices = () => t.rest.sent.filter((m) => /逾時/.test(m.content))
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  t.sockets[0].receive({ op: 0, t: 'RESUMED', s: 9 })
  await settle()
  t.sockets[0].receive({ op: 0, t: 'RESUMED', s: 10 })
  await settle()
  assert.equal(timeoutNotices().length, 1)
  assert.equal(timeoutNotices()[0].replyTo, msg.id)
  assert.equal(controller.store.getRequest(requestId)?.status, 'posted')

  const late = await controller.engine.handleBotComplete({ requestId, answer: 'after restart' })
  assert.equal(late.delivery, 'new_message')
})

test('a replayed message whose request was never saved is dispatched; concurrent replays dispatch once', async () => {
  const t = setup()
  const msg = makeMessage({ content: 'crashed before the request was saved' })
  await mountWorker(main, { host: host({ [STORAGE_KEYS.dedupe]: [{ messageId: msg.id, seenAt: 1 }] }) })
  const engine = getActiveBridgeController()!.engine
  assert.equal((await engine.handleIncomingMessage({ ...msg })).reason, 'dispatched')
  assert.equal(t.dispatched.length, 1)

  const twin = makeMessage({ content: 'delivered twice at once' })
  const both = await Promise.all([engine.handleIncomingMessage({ ...twin }), engine.handleIncomingMessage({ ...twin })])
  assert.deepEqual(both.map((r) => r.reason).sort(), ['dispatched', 'duplicate_message'])
  assert.equal(t.dispatched.filter((d) => d.payload.message_id === twin.id).length, 1)
})

const CONTENT_INTENT = 1 << 15
const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
const unmentioned = (content: string, overrides = {}) => guildMessage(content, { content, mentions: [], ...overrides })

function mentionFreeHost(storage: Record<string, unknown> = {}) {
  const h = host(storage)
  return mockHost({ settings: { ...h.data().settings, requireMention: false } as never, secrets: h.data().secrets as never, storage: h.data().storage as never })
}

test('requireMention=true: no MESSAGE_CONTENT intent and unmentioned channel messages are not sent', async () => {
  const t = setup()
  await mountWorker(main, { host: host({ [STORAGE_KEYS.gateway]: null }) })
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  const identify = t.sockets[0].sent[0] as { op: number; d: { intents: number } }
  assert.equal(identify.op, 2)
  assert.equal(identify.d.intents & CONTENT_INTENT, 0)
  const res = await getActiveBridgeController()!.engine.handleIncomingMessage(unmentioned('no mention'))
  assert.equal(res.reason, 'not_mentioned')
  assert.equal(t.dispatched.length, 0)
})

test('requireMention=false: drops the old session, identifies with MESSAGE_CONTENT, owner needs no @ in the allowlist', async () => {
  const t = setup()
  t.rest.channels.set(THREAD_IN_ALLOWED, { id: THREAD_IN_ALLOWED, type: 11, parent_id: ALLOWED_CHANNEL })
  const h = mentionFreeHost()
  await mountWorker(main, { host: h })
  assert.equal(t.gatewayOptions[0].session, null, 'a session identified without MESSAGE_CONTENT cannot be resumed')
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  const identify = t.sockets[0].sent[0] as { op: number; d: { intents: number } }
  assert.equal(identify.op, 2)
  assert.equal(identify.d.intents & CONTENT_INTENT, CONTENT_INTENT)
  await settle()
  assert.equal(h.data().storage[STORAGE_KEYS.gateway], undefined)

  // READY is not part of this flow; the identity comes from the controller's session.
  ;(getActiveBridgeController() as unknown as { session: unknown }).session = SESSION
  const engine = getActiveBridgeController()!.engine
  assert.equal((await engine.handleIncomingMessage(unmentioned('plain'))).reason, 'dispatched')
  assert.equal((await engine.handleIncomingMessage(unmentioned('in thread', { channel_id: THREAD_IN_ALLOWED }))).reason, 'dispatched')
  assert.equal(t.dispatched[1].payload.thread_id, THREAD_IN_ALLOWED)
  const sentBefore = t.rest.sent.length
  const stranger = await engine.handleIncomingMessage(unmentioned('chatter', { author: { id: '100000000000000099' } }))
  assert.equal(stranger.reason, 'not_mentioned')
  assert.equal(t.rest.sent.length, sentBefore, 'others are ignored silently')
  const outside = await engine.handleIncomingMessage(unmentioned('elsewhere', { channel_id: '999999999999999999' }))
  assert.equal(outside.reason, 'channel_not_allowed')
  assert.equal(t.dispatched.length, 2)
})

test('switching requireMention reconnects with a fresh IDENTIFY; other settings do not reconnect', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const orca = (getActiveBridgeController() as unknown as { orca: { settings: { set(k: string, v: unknown): Promise<void> } } }).orca
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(t.sockets[0].sent[0].op, 6)

  await orca.settings.set('requestTimeoutSec', 300)
  await settle()
  assert.equal(t.sockets.length, 1)

  await orca.settings.set('requireMention', false)
  await settle()
  assert.equal(t.sockets.length, 2)
  assert.equal(t.sockets[0].closedWith, 4000)
  assert.equal(t.gatewayOptions[1].session, null)
  t.sockets[1].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  const identify = t.sockets[1].sent[0] as { op: number; d: { intents: number } }
  assert.equal(identify.op, 2, 'IDENTIFY, not RESUME')
  assert.equal(identify.d.intents & CONTENT_INTENT, CONTENT_INTENT)
  t.sockets[1].receive({ op: 0, t: 'READY', s: 1, d: { session_id: 'sess_2', resume_gateway_url: 'wss://r2', user: { id: BOT_ID }, application: { id: APP_ID } } })

  await orca.settings.set('requireMention', true)
  await settle()
  assert.equal(t.sockets.length, 3)
  t.sockets[2].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(t.sockets[2].sent[0].op, 2)
  assert.equal((t.sockets[2].sent[0] as { d: { intents: number } }).d.intents & CONTENT_INTENT, 0)
})

test('an edit that adds the @mention dispatches once; edits of a dispatched message never resend', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const original = unmentioned('forgot the mention')
  assert.equal((await engine.handleIncomingMessage(original)).reason, 'not_mentioned')
  const edited = { ...original, content: `<@${BOT_ID}> forgot the mention`, mentions: [{ id: BOT_ID }] }
  assert.equal((await engine.handleIncomingMessage(edited, true)).reason, 'dispatched')
  assert.equal(t.dispatched[0].payload.text, 'forgot the mention')
  assert.equal(t.dispatched[0].payload.message_id, original.id)
  assert.equal((await engine.handleIncomingMessage({ ...edited, content: `${edited.content} again` }, true)).reason, 'duplicate_message')
  assert.equal(t.dispatched.length, 1)

  // CREATE and UPDATE of the same message racing: one webhook call.
  const raced = guildMessage('raced')
  const both = await Promise.all([engine.handleIncomingMessage(raced), engine.handleIncomingMessage({ ...raced, content: `${raced.content}!` }, true)])
  assert.deepEqual(both.map((r) => r.reason).sort(), ['dispatched', 'duplicate_message'])
  assert.equal(t.dispatched.filter((d) => d.payload.message_id === raced.id).length, 1)
})

test('requireMention=false: editing an already dispatched message does not resend', async () => {
  const t = setup()
  await mountWorker(main, { host: mentionFreeHost() })
  ;(getActiveBridgeController() as unknown as { session: unknown }).session = SESSION
  const engine = getActiveBridgeController()!.engine
  const msg = unmentioned('typo')
  assert.equal((await engine.handleIncomingMessage(msg)).reason, 'dispatched')
  assert.equal((await engine.handleIncomingMessage({ ...msg, content: 'typo fixed' }, true)).reason, 'duplicate_message')
  assert.equal(t.dispatched.length, 1)
})

test('edits of refused, /pair and reply-only messages are not answered again', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const refused = guildMessage('let me in', { author: { id: '100000000000000099' } })
  const pair = makeMessage({ content: '/pair 123456' })
  const unknown = makeMessage({ content: '/new grok hi' })
  for (const msg of [refused, pair, unknown]) {
    assert.equal((await engine.handleIncomingMessage(msg)).handled, true)
    const sent = t.rest.sent.length
    const res = await engine.handleIncomingMessage({ ...msg, content: `${msg.content} (edited)` }, true)
    assert.equal(res.handled, false)
    assert.equal(t.rest.sent.length, sent, msg.content)
  }
  assert.equal(t.dispatched.length, 0)
})

test('Gateway MESSAGE_UPDATE reaches the engine as an edit; partial updates do nothing', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  t.sockets[0].receive({ op: 10, d: { heartbeat_interval: 1000 } })
  t.sockets[0].receive({ op: 0, t: 'RESUMED', s: 8 })
  const msg = makeMessage({ content: 'via gateway' })
  t.sockets[0].receive({ op: 0, t: 'MESSAGE_UPDATE', s: 9, d: { id: msg.id, channel_id: DM_CHANNEL, embeds: [] } })
  await settle()
  assert.equal(t.dispatched.length, 0)
  t.sockets[0].receive({ op: 0, t: 'MESSAGE_UPDATE', s: 10, d: msg })
  await settle()
  assert.equal(t.dispatched.length, 1)
  t.sockets[0].receive({ op: 0, t: 'MESSAGE_CREATE', s: 11, d: msg })
  await settle()
  assert.equal(t.dispatched.length, 1)
})

test('edits of messages created more than 15 minutes ago are ignored, even if they never dispatched', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const old = unmentioned('late fix', { id: snowflakeAt(Date.now() - EDIT_WINDOW_MS - 60_000) })
  assert.equal((await engine.handleIncomingMessage(old)).reason, 'not_mentioned')
  const edited = { ...old, content: `<@${BOT_ID}> late fix`, mentions: [{ id: BOT_ID }] }
  assert.equal((await engine.handleIncomingMessage(edited, true)).reason, 'edit_too_old')
  assert.equal((await engine.handleIncomingMessage({ ...edited, id: 'not-a-snowflake' }, true)).reason, 'edit_too_old')
  assert.equal(t.dispatched.length, 0)
})

test('a dispatched message edited within 15 minutes is not resent after 200 newer requests', async () => {
  const t = setup()
  await mountWorker(main, { host: host() })
  const engine = getActiveBridgeController()!.engine
  const first = makeMessage({ content: 'first' })
  assert.equal((await engine.handleIncomingMessage(first)).reason, 'dispatched')
  for (let i = 0; i < 205; i++) await engine.handleIncomingMessage(makeMessage({ content: `n${i}` }))
  assert.equal(t.dispatched.length, 206)
  assert.equal((await engine.handleIncomingMessage({ ...first, content: 'first, edited' }, true)).reason, 'duplicate_message')
  assert.equal(t.dispatched.length, 206)
})

test('posted request records past the edit window are evicted down to 200; younger ones are kept', async () => {
  const mem = new Map<string, unknown>()
  const store = new BridgeStore({ get: async (k) => (mem.get(k) ?? null) as never, set: async (k, v) => void mem.set(k, v), delete: async (k) => void mem.delete(k) })
  const save = (i: number, createdAt: number) =>
    store.saveRequest({ requestId: `r${i}`, messageId: `m${i}`, status: 'posted', createdAt } as BridgeRequestRecord)
  const t0 = 1_800_000_000_000
  for (let i = 0; i < 250; i++) await save(i, t0 + i)
  assert.equal(store.listRequests(1000).length, 250, 'all inside the window')
  await save(250, t0 + EDIT_WINDOW_MS + 100)
  assert.equal(store.listRequests(1000).length, 200)
  assert.equal(store.hasRequestForMessage('m249'), true)
  assert.equal(store.hasRequestForMessage('m0'), false)
})

test('an unfinished request past the edit window is never evicted and its callback still posts', async () => {
  let now = 1_800_000_000_000
  const t = setup({ now: () => now })
  await mountWorker(main, { host: host() })
  const controller = getActiveBridgeController()!
  const orca = (controller as unknown as { orca: { settings: { set(k: string, v: unknown): Promise<void> } } }).orca
  await orca.settings.set('requestTimeoutSec', 3600)
  await controller.engine.handleIncomingMessage(makeMessage({ content: 'long job' }))
  const requestId = t.dispatched[0].payload.request_id
  assert.equal(controller.store.getRequest(requestId)?.deadlineAt, now + 3_600_000)

  now += EDIT_WINDOW_MS + 60_000
  for (let i = 0; i < 205; i++) await controller.engine.handleIncomingMessage(makeMessage({ content: `n${i}` }))
  assert.equal(controller.store.getRequest(requestId)?.status, 'dispatched')

  const result = await controller.engine.handleBotComplete({ requestId, answer: 'long job done' })
  assert.equal(result.ok, true)
  assert.ok([...t.rest.sent, ...t.rest.edits].some((m) => /long job done/.test(m.content)))
})

test('restart re-arms the timeout of an in-flight request older than the newest 200 records', async () => {
  setup()
  const t0 = Date.now()
  const records = [{ requestId: 'r_oldest', messageId: 'm_oldest', status: 'dispatched', createdAt: t0 - 1000, deadlineAt: t0 + 3_600_000 }]
  for (let i = 0; i < 250; i++) records.push({ requestId: `r${i}`, messageId: `m${i}`, status: 'posted', createdAt: t0 + i, deadlineAt: t0 })
  await mountWorker(main, { host: host({ [STORAGE_KEYS.requests]: records }) })
  const timers = (getActiveBridgeController()!.engine as unknown as { timers: Map<string, unknown> }).timers
  assert.equal(timers.has('r_oldest'), true)
})

for (const mentionFree of [false, true]) {
  test(`requireMention=${!mentionFree}: /pair in a channel or thread is ignored silently, created or edited, with or without @`, async () => {
    const t = setup()
    t.rest.channels.set(THREAD_IN_ALLOWED, { id: THREAD_IN_ALLOWED, type: 11, parent_id: ALLOWED_CHANNEL })
    await mountWorker(main, { host: mentionFree ? mentionFreeHost() : host() })
    ;(getActiveBridgeController() as unknown as { session: unknown }).session = SESSION
    const engine = getActiveBridgeController()!.engine
    const plain = guildMessage('hello there')
    const msgs = [
      guildMessage('/pair 123456'),
      unmentioned('/pair 123456'),
      guildMessage('/pair 123456', { channel_id: THREAD_IN_ALLOWED }),
      { ...plain, content: `<@${BOT_ID}> /pair 654321` }
    ]
    for (const msg of msgs) {
      for (const edited of [false, true]) {
        const res = await engine.handleIncomingMessage(msg, edited)
        assert.equal(res.reason, 'pair_in_guild', `${msg.content} edited=${edited}`)
      }
    }
    assert.equal(t.dispatched.length, 0)
    assert.equal(t.rest.sent.length, 0)
  })
}
