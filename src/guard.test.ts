import { assert, test } from 'orca/testing'
import { DISCORD_MESSAGE_LIMIT, MAX_REPLY_CHARS, splitMessage, TRUNCATION_MARK } from './discord/format'
import { buildConversationKey, evaluateIncomingMessage, generatePairingCode, PAIRING_TTL_MS, type GuardContext } from './guard'
import {
  ALLOWED_CHANNEL,
  APP_ID,
  BOT_ID,
  DM_CHANNEL,
  guildMessage,
  makeMessage,
  OTHER_CHANNEL,
  OWNER_ID,
  STRANGER_ID,
  THREAD_IN_ALLOWED
} from './mock-discord'
import { resolveBotRoutes } from './routes'
import type { OwnerPairingState } from './types'

const NOW = 1_800_000_000_000
const { defaultRoute, routes } = resolveBotRoutes({
  targetBot: 'Tars',
  webhookUrl: 'https://hooks.example/default',
  botRoutes: 'codex=https://hooks.example/codex'
})
const PAIRED: OwnerPairingState = { ownerUserId: OWNER_ID, ownerDmChannelId: DM_CHANNEL, pairedAt: NOW - 1 }

function ctx(overrides: Partial<GuardContext> = {}): GuardContext {
  return { ownerState: PAIRED, allowedChannelIds: [ALLOWED_CHANNEL], defaultRoute, routes, botUserId: BOT_ID, requireMention: true, now: NOW, ...overrides }
}

test('guard: bot, webhook and own messages are ignored (no echo)', () => {
  for (const author of [{ id: STRANGER_ID, bot: true }, { id: BOT_ID }]) {
    assert.equal(evaluateIncomingMessage(makeMessage({ author }), ctx()).action, 'ignore')
  }
  assert.equal(evaluateIncomingMessage(makeMessage({ webhook_id: '1' }), ctx()).action, 'ignore')
  assert.equal(evaluateIncomingMessage(makeMessage({ type: 7 }), ctx()).action, 'ignore')
})

test('guard: unpaired DM only accepts /pair and never dispatches', () => {
  const unpaired = ctx({ ownerState: {} })
  const plain = evaluateIncomingMessage(makeMessage({ content: 'do something' }), unpaired)
  assert.equal(plain.action, 'reply_only')
  assert.equal(plain.action === 'reply_only' && plain.reason, 'pairing_required')

  const pendingCode = generatePairingCode(NOW)
  const withCode = ctx({ ownerState: { pendingCode } })
  const ok = evaluateIncomingMessage(makeMessage({ content: `/pair ${pendingCode.code}` }), withCode)
  assert.equal(ok.action, 'pair_success')
  assert.equal(ok.action === 'pair_success' && ok.nextOwnerState.ownerUserId, OWNER_ID)
  assert.equal(ok.action === 'pair_success' && ok.nextOwnerState.ownerDmChannelId, DM_CHANNEL)
})

test('guard: pairing code expires after 10 minutes', () => {
  const pendingCode = generatePairingCode(NOW)
  const late = ctx({ ownerState: { pendingCode }, now: NOW + PAIRING_TTL_MS + 1 })
  const d = evaluateIncomingMessage(makeMessage({ content: `/pair ${pendingCode.code}` }), late)
  assert.equal(d.action === 'reply_only' && d.reason, 'pairing_expired')
  assert.equal(d.action === 'reply_only' && d.nextOwnerState?.pendingCode, undefined)
})

test('guard: 5 wrong pairing codes void the code', () => {
  let ownerState: OwnerPairingState = { pendingCode: { ...generatePairingCode(NOW), code: '123456' } }
  const reasons: string[] = []
  for (let i = 0; i < 5; i++) {
    const d = evaluateIncomingMessage(makeMessage({ content: '/pair 654321' }), ctx({ ownerState }))
    assert.equal(d.action, 'reply_only')
    if (d.action !== 'reply_only') return
    reasons.push(d.reason)
    ownerState = d.nextOwnerState ?? ownerState
  }
  assert.deepEqual(reasons, ['pairing_invalid', 'pairing_invalid', 'pairing_invalid', 'pairing_invalid', 'pairing_locked'])
  assert.equal(ownerState.pendingCode, undefined)
  // The right code no longer works once voided.
  const after = evaluateIncomingMessage(makeMessage({ content: '/pair 123456' }), ctx({ ownerState }))
  assert.equal(after.action === 'reply_only' && after.reason, 'pairing_required')
})

test('guard: DM from a non-owner is refused; owner DM dispatches', () => {
  const stranger = evaluateIncomingMessage(makeMessage({ author: { id: STRANGER_ID }, channel_id: '7' }), ctx())
  assert.equal(stranger.action === 'reply_only' && stranger.reason, 'unauthorized_sender')
  const owner = evaluateIncomingMessage(makeMessage({ content: 'run tests' }), ctx())
  assert.equal(owner.action, 'dispatch')
  assert.equal(owner.action === 'dispatch' && owner.webhookUrl, 'https://hooks.example/default')
  const again = evaluateIncomingMessage(makeMessage({ content: '/pair 123456' }), ctx())
  assert.equal(again.action === 'reply_only' && again.reason, 'already_paired')
})

test('guard: guild message needs allowlisted channel, @mention and the owner', () => {
  const ok = evaluateIncomingMessage(guildMessage('look at this'), ctx())
  assert.equal(ok.action, 'dispatch')
  assert.equal(ok.action === 'dispatch' && ok.promptText, 'look at this')
  assert.equal(ok.action === 'dispatch' && ok.allowedVia, ALLOWED_CHANNEL)

  const noMention = evaluateIncomingMessage(guildMessage('x', { content: 'x', mentions: [] }), ctx())
  assert.equal(noMention.action === 'ignore' && noMention.reason, 'not_mentioned')
  const otherMention = evaluateIncomingMessage(guildMessage('x', { mentions: [{ id: STRANGER_ID }] }), ctx())
  assert.equal(otherMention.action === 'ignore' && otherMention.reason, 'not_mentioned')
  const unknownBot = evaluateIncomingMessage(guildMessage('x'), ctx({ botUserId: undefined }))
  assert.equal(unknownBot.action, 'ignore')

  const wrongChannel = evaluateIncomingMessage(guildMessage('x', { channel_id: OTHER_CHANNEL }), ctx())
  assert.equal(wrongChannel.action === 'ignore' && wrongChannel.reason, 'channel_not_allowed')

  const stranger = evaluateIncomingMessage(guildMessage('x', { author: { id: STRANGER_ID } }), ctx())
  assert.equal(stranger.action === 'reply_only' && stranger.reason, 'unauthorized_sender')
  const unpaired = evaluateIncomingMessage(guildMessage('x'), ctx({ ownerState: {} }))
  assert.equal(unpaired.action === 'reply_only' && unpaired.reason, 'unauthorized_sender')
})

test('guard: thread messages pass through their allowlisted parent channel', () => {
  const inThread = guildMessage('x', { channel_id: THREAD_IN_ALLOWED })
  assert.equal(evaluateIncomingMessage(inThread, ctx()).action, 'ignore')
  const d = evaluateIncomingMessage(inThread, ctx({ parentChannelId: ALLOWED_CHANNEL }))
  assert.equal(d.action === 'dispatch' && d.allowedVia, ALLOWED_CHANNEL)
  const otherParent = evaluateIncomingMessage(inThread, ctx({ parentChannelId: OTHER_CHANNEL }))
  assert.equal(otherParent.action, 'ignore')
})

test('guard: requireMention=false lets the owner skip @ only inside the allowlist; others stay silent', () => {
  const free = ctx({ requireMention: false })
  const plain = (overrides = {}) => guildMessage('x', { content: 'run it', mentions: [], ...overrides })

  const owner = evaluateIncomingMessage(plain(), free)
  assert.equal(owner.action === 'dispatch' && owner.promptText, 'run it')
  assert.equal(owner.action === 'dispatch' && owner.allowedVia, ALLOWED_CHANNEL)
  const inThread = evaluateIncomingMessage(plain({ channel_id: THREAD_IN_ALLOWED }), ctx({ requireMention: false, parentChannelId: ALLOWED_CHANNEL }))
  assert.equal(inThread.action === 'dispatch' && inThread.allowedVia, ALLOWED_CHANNEL)

  const stranger = evaluateIncomingMessage(plain({ author: { id: STRANGER_ID } }), free)
  assert.equal(stranger.action === 'ignore' && stranger.reason, 'not_mentioned')
  const unpaired = evaluateIncomingMessage(plain(), ctx({ requireMention: false, ownerState: {} }))
  assert.equal(unpaired.action, 'ignore')
  const outside = evaluateIncomingMessage(plain({ channel_id: OTHER_CHANNEL }), free)
  assert.equal(outside.action === 'ignore' && outside.reason, 'channel_not_allowed')
  // Mentioned strangers still get the refusal; an unknown bot identity still fails closed.
  const mentionedStranger = evaluateIncomingMessage(guildMessage('x', { author: { id: STRANGER_ID } }), free)
  assert.equal(mentionedStranger.action === 'reply_only' && mentionedStranger.reason, 'unauthorized_sender')
  assert.equal(evaluateIncomingMessage(plain(), ctx({ requireMention: false, botUserId: undefined })).action, 'ignore')

  assert.equal(evaluateIncomingMessage(plain(), ctx()).action, 'ignore', 'requireMention=true keeps needing @')
})

test('guard: /new <harness> routes, unknown harness is refused, other commands use the default', () => {
  const codex = evaluateIncomingMessage(makeMessage({ content: '/new codex fix the build' }), ctx())
  assert.equal(codex.action === 'dispatch' && codex.targetBot, 'codex')
  assert.equal(codex.action === 'dispatch' && codex.webhookUrl, 'https://hooks.example/codex')
  assert.equal(codex.action === 'dispatch' && codex.promptText, 'fix the build')

  const unknown = evaluateIncomingMessage(guildMessage('/new grok hi'), ctx())
  assert.equal(unknown.action, 'reply_only')
  assert.equal(unknown.action === 'reply_only' && unknown.reason, 'unknown_harness')
  assert.match(unknown.action === 'reply_only' ? unknown.replyText : '', /`Tars`、`codex`/)
  assert.equal((unknown.action === 'reply_only' ? unknown.replyText : '').includes('hooks.example'), false)

  for (const content of ['/new 幫我看一下', '/ask 幫我看一下', '幫我看一下']) {
    const d = evaluateIncomingMessage(makeMessage({ content }), ctx())
    assert.equal(d.action === 'dispatch' && d.targetBot, 'Tars', content)
    assert.equal(d.action === 'dispatch' && d.promptText, '幫我看一下', content)
  }
  const empty = evaluateIncomingMessage(makeMessage({ content: '/new codex' }), ctx())
  assert.equal(empty.action === 'reply_only' && empty.reason, 'empty_prompt')
  const attachmentOnly = evaluateIncomingMessage(makeMessage({ content: '' }), ctx())
  assert.equal(attachmentOnly.action === 'reply_only' && attachmentOnly.reason, 'empty_prompt')
})

test('conversation_key is opaque and distinguishes DM, channel, thread and route', () => {
  const base = { applicationId: APP_ID, targetBot: 'Tars', guildId: '1', channelId: ALLOWED_CHANNEL }
  const key = buildConversationKey(base)
  assert.match(key, /^conv_[0-9a-f]{32}$/)
  assert.equal(key.includes(ALLOWED_CHANNEL), false)
  assert.equal(buildConversationKey({ ...base }), key)
  assert.notEqual(buildConversationKey({ ...base, channelId: THREAD_IN_ALLOWED }), key)
  assert.notEqual(buildConversationKey({ ...base, guildId: undefined }), key)
  assert.notEqual(buildConversationKey({ ...base, targetBot: 'codex' }), key)
})

test('splitMessage: every chunk fits 2000, prefers newlines, caps the total at 12000', () => {
  const line = 'x'.repeat(150)
  const text = Array.from({ length: 30 }, (_, i) => `${i}:${line}`).join('\n')
  const chunks = splitMessage(text)
  assert.ok(chunks.length > 1)
  for (const c of chunks) assert.ok(c.length <= DISCORD_MESSAGE_LIMIT, `chunk of ${c.length}`)
  // Cut at line boundaries: every chunk ends with a complete numbered line.
  for (const c of chunks) assert.match(c, /\d+:x{150}$/)
  assert.equal(chunks.join('\n'), text)

  const huge = splitMessage('y'.repeat(50_000))
  for (const c of huge) assert.ok(c.length <= DISCORD_MESSAGE_LIMIT)
  const joined = huge.join('')
  assert.ok(joined.length <= MAX_REPLY_CHARS)
  assert.ok(joined.endsWith(TRUNCATION_MARK.trim()))

  // No separators and astral characters: hard cut, never a broken surrogate pair.
  const emoji = splitMessage('😀'.repeat(1500))
  for (const c of emoji) {
    assert.ok(c.length <= DISCORD_MESSAGE_LIMIT)
    assert.equal(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(c), false)
  }
  assert.deepEqual(splitMessage('short'), ['short'])
})
