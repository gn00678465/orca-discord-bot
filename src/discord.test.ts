import { assert, test } from 'orca/testing'
import { DISALLOWED_INTENT_ERROR, DiscordGateway, GATEWAY_INTENTS, GATEWAY_URL, MESSAGE_CONTENT_INTENT } from './discord/gateway'
import { DISCORD_API_BASE, DiscordRest, routeKey } from './discord/rest'
import { APP_ID, BOT_ID, FakeTimers, makeMessage, MockSocket } from './mock-discord'
import type { ConnectionState, GatewaySession } from './types'

function harness(session: GatewaySession | null = null, intents?: number) {
  const timers = new FakeTimers()
  const sockets: MockSocket[] = []
  const messages: string[] = []
  const states: ConnectionState[] = []
  const errors: Array<string | undefined> = []
  const sessions: Array<GatewaySession | null> = []
  const gateway = new DiscordGateway({
    token: 'test-token',
    session,
    intents,
    timers,
    random: () => 0.5,
    createSocket: (url) => {
      const s = new MockSocket(url)
      sockets.push(s)
      return s
    },
    onMessage: (m, edited) => messages.push(edited ? `${m.id}:edit` : m.id),
    onStatus: (s, e) => (states.push(s), errors.push(e)),
    onSession: (s) => sessions.push(s)
  })
  return { gateway, timers, sockets, messages, states, errors, sessions, last: () => sockets[sockets.length - 1] }
}

const READY = {
  op: 0,
  t: 'READY',
  s: 1,
  d: {
    session_id: 'sess_1',
    resume_gateway_url: 'wss://resume.example',
    user: { id: BOT_ID },
    application: { id: APP_ID }
  }
}

test('gateway: HELLO -> IDENTIFY -> heartbeat -> drop -> RESUME', () => {
  const h = harness()
  h.gateway.start()
  assert.equal(h.sockets.length, 1)
  assert.equal(h.last().url, `${GATEWAY_URL}/?v=10&encoding=json`)

  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  const identify = h.last().sent[0] as { op: number; d: { token: string; intents: number } }
  assert.equal(identify.op, 2)
  assert.equal(identify.d.token, 'test-token')
  assert.equal(identify.d.intents, GATEWAY_INTENTS)
  assert.equal(GATEWAY_INTENTS, 512 | 4096)
  assert.equal(identify.d.intents & 32768, 0, 'MESSAGE_CONTENT must not be requested')

  // First beat after interval * jitter (0.5), carrying the last seq (none yet).
  h.timers.advance(499)
  assert.equal(h.last().sent.length, 1)
  h.timers.advance(1)
  assert.deepEqual(h.last().sent[1], { op: 1, d: null })
  h.last().receive({ op: 11 })

  h.last().receive(READY)
  assert.equal(h.states.at(-1), 'connected')
  assert.equal(h.sessions.at(-1)?.sessionId, 'sess_1')
  assert.equal(h.sessions.at(-1)?.seq, 1)
  h.last().receive({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: makeMessage({ id: 'm_1' }) })
  assert.deepEqual(h.messages, ['m_1'])
  assert.equal(h.gateway.getSession()?.seq, 2)

  h.timers.advance(1000)
  assert.deepEqual(h.last().sent.at(-1), { op: 1, d: 2 })
  h.last().receive({ op: 11 })

  // Abnormal close: reconnect after backoff to the resume URL and RESUME with the last seq.
  h.last().drop(1006)
  assert.equal(h.sockets.length, 1)
  h.timers.advance(1000)
  assert.equal(h.sockets.length, 2)
  assert.equal(h.last().url, 'wss://resume.example/?v=10&encoding=json')
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.deepEqual(h.last().sent[0], { op: 6, d: { token: 'test-token', session_id: 'sess_1', seq: 2 } })
  h.last().receive({ op: 0, t: 'RESUMED', s: 3 })
  assert.equal(h.states.at(-1), 'connected')
})

test('gateway: a stored session resumes on restart instead of identifying', () => {
  const h = harness({ sessionId: 'sess_9', resumeUrl: 'wss://resume.example', seq: 41, botUserId: BOT_ID, applicationId: APP_ID })
  h.gateway.start()
  assert.equal(h.last().url, 'wss://resume.example/?v=10&encoding=json')
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.deepEqual(h.last().sent[0], { op: 6, d: { token: 'test-token', session_id: 'sess_9', seq: 41 } })

  // stop() keeps the session resumable: closes with a 4xxx code, not 1000/1001.
  h.gateway.stop()
  assert.equal(h.last().closedWith, 4000)
  assert.equal(h.gateway.getSession()?.sessionId, 'sess_9')
})

test('gateway: zombie connection, RECONNECT, INVALID_SESSION and fatal closes', () => {
  const h = harness()
  h.gateway.start()
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  h.last().receive(READY)
  h.timers.advance(500) // beat 1, never acknowledged
  h.timers.advance(1000) // beat 2 finds no ACK: zombie
  assert.equal(h.sockets[0].closedWith, 4000)
  h.timers.advance(0)
  assert.equal(h.sockets.length, 2)
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(h.last().sent[0].op, 6)

  // op 7 RECONNECT -> immediate resume.
  h.last().receive({ op: 7 })
  h.timers.advance(0)
  assert.equal(h.sockets.length, 3)

  // op 9 d=false -> session gone, wait 1-5 s, fresh IDENTIFY on the default URL.
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  h.last().receive({ op: 9, d: false })
  assert.equal(h.sessions.at(-1), null)
  h.timers.advance(2999)
  assert.equal(h.sockets.length, 3)
  h.timers.advance(1)
  assert.equal(h.sockets.length, 4)
  assert.equal(h.last().url, `${GATEWAY_URL}/?v=10&encoding=json`)
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  assert.equal(h.last().sent[0].op, 2)

  // 4004 authentication failed: stop retrying.
  h.last().drop(4004, 'Authentication failed')
  h.timers.advance(120_000)
  assert.equal(h.sockets.length, 4)
  assert.equal(h.states.at(-1), 'error')
})

test('gateway: MESSAGE_CONTENT is opt-in, recorded on the session, and 4014 says how to fix it', () => {
  const h = harness(null, GATEWAY_INTENTS | MESSAGE_CONTENT_INTENT)
  h.gateway.start()
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  const identify = h.last().sent[0] as { d: { intents: number } }
  assert.equal(identify.d.intents, GATEWAY_INTENTS | 32768)
  h.last().receive(READY)
  assert.equal(h.sessions.at(-1)?.intents, GATEWAY_INTENTS | 32768)

  h.last().drop(4014, 'Disallowed intent(s).')
  h.timers.advance(120_000)
  assert.equal(h.sockets.length, 1)
  assert.equal(h.states.at(-1), 'error')
  assert.equal(h.errors.at(-1), DISALLOWED_INTENT_ERROR)
  assert.match(DISALLOWED_INTENT_ERROR, /Message Content Intent/)
  assert.match(DISALLOWED_INTENT_ERROR, /requireMention/)
})

test('gateway: full MESSAGE_UPDATE is delivered as an edit; partial updates are dropped', () => {
  const h = harness()
  h.gateway.start()
  h.last().receive({ op: 10, d: { heartbeat_interval: 1000 } })
  h.last().receive(READY)
  h.last().receive({ op: 0, t: 'MESSAGE_UPDATE', s: 2, d: makeMessage({ id: 'm_full' }) })
  h.last().receive({ op: 0, t: 'MESSAGE_UPDATE', s: 3, d: { id: 'm_embed', channel_id: '1', embeds: [] } })
  const { content: _c, ...noContent } = makeMessage({ id: 'm_nocontent' })
  h.last().receive({ op: 0, t: 'MESSAGE_UPDATE', s: 4, d: noContent })
  const { author: _a, ...noAuthor } = makeMessage({ id: 'm_noauthor' })
  h.last().receive({ op: 0, t: 'MESSAGE_UPDATE', s: 5, d: noAuthor })
  assert.deepEqual(h.messages, ['m_full:edit'])
  assert.equal(h.gateway.getSession()?.seq, 5)
})

test('rest: 429 waits retry_after and retries; exhausted buckets wait for reset', async () => {
  let now = 1_000_000
  const sleeps: number[] = []
  const calls: Array<{ url: string; init: RequestInit }> = []
  const responses = [
    new Response(JSON.stringify({ message: 'You are being rate limited.', retry_after: 1.5, global: false }), { status: 429 }),
    new Response(JSON.stringify({ id: 'm_out' }), {
      status: 200,
      headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '2.25' }
    }),
    new Response(JSON.stringify({ id: 'm_out2' }), { status: 200 })
  ]
  const rest = new DiscordRest({
    token: 'secret-token',
    now: () => now,
    sleepImpl: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return responses.shift()!
    }) as unknown as typeof fetch
  })

  const id = await rest.sendMessage('123456789012345678', 'hi', '223456789012345678')
  assert.equal(id, 'm_out')
  assert.deepEqual(sleeps, [1500])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, `${DISCORD_API_BASE}/channels/123456789012345678/messages`)
  const body = JSON.parse(String(calls[0].init.body))
  assert.deepEqual(body.message_reference, { message_id: '223456789012345678', fail_if_not_exists: false })
  assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false })
  assert.equal((calls[0].init.headers as Record<string, string>).Authorization, 'Bot secret-token')

  // Bucket exhausted by the previous response: the next call on the route waits first.
  await rest.sendMessage('123456789012345678', 'again')
  assert.deepEqual(sleeps, [1500, 2250])
  assert.equal(
    routeKey('PATCH', '/channels/123456789012345678/messages/223456789012345678'),
    'PATCH /channels/123456789012345678/messages/:id'
  )
})

test('rest: gives up after maxAttempts 429s and surfaces non-OK statuses', async () => {
  const rest = new DiscordRest({
    token: 't',
    maxAttempts: 2,
    sleepImpl: async () => undefined,
    fetchImpl: (async () => new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 })) as unknown as typeof fetch
  })
  await assert.rejects(rest.editMessage('1', '2', 'x'), /rate limited/)
  const forbidden = new DiscordRest({
    token: 't',
    fetchImpl: (async () => new Response('{"message":"Missing Access"}', { status: 403 })) as unknown as typeof fetch
  })
  await assert.rejects(forbidden.getChannel('1'), /HTTP 403/)
})
