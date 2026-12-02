// Test doubles: an in-memory Discord REST surface, a scriptable WebSocket and a manual clock.
import type { DiscordMessagePayload, GatewayTimers, SocketLike } from './discord/gateway'
import type { DiscordOutbound } from './discord/rest'

export const BOT_ID = '900000000000000001'
export const APP_ID = '900000000000000002'
export const OWNER_ID = '100000000000000001'
export const STRANGER_ID = '100000000000000002'
export const DM_CHANNEL = '200000000000000001'
export const ALLOWED_CHANNEL = '300000000000000001'
export const OTHER_CHANNEL = '300000000000000002'
export const THREAD_IN_ALLOWED = '400000000000000001'
export const GUILD_ID = '500000000000000001'

let nextId = 1

/** A unique snowflake id whose encoded creation time is `ms`. */
export function snowflakeAt(ms: number): string {
  return String((BigInt(ms - 1420070400000) << 22n) + BigInt(nextId++))
}

export function makeMessage(overrides: Partial<DiscordMessagePayload> = {}): DiscordMessagePayload {
  return {
    id: snowflakeAt(Date.now()),
    channel_id: DM_CHANNEL,
    type: 0,
    content: 'hello',
    author: { id: OWNER_ID, username: 'owner' },
    mentions: [],
    ...overrides
  }
}

export function guildMessage(content: string, overrides: Partial<DiscordMessagePayload> = {}): DiscordMessagePayload {
  return makeMessage({
    guild_id: GUILD_ID,
    channel_id: ALLOWED_CHANNEL,
    content: `<@${BOT_ID}> ${content}`,
    mentions: [{ id: BOT_ID }],
    ...overrides
  })
}

export class MockDiscordRest implements DiscordOutbound {
  readonly sent: Array<{ id: string; channelId: string; content: string; replyTo?: string }> = []
  readonly edits: Array<{ channelId: string; messageId: string; content: string }> = []
  readonly reactions: Array<{ op: 'add' | 'remove'; messageId: string; emoji: string }> = []
  readonly channels = new Map<string, { id: string; type: number; parent_id?: string | null }>()
  private counter = 0

  async sendMessage(channelId: string, content: string, replyTo?: string): Promise<string> {
    const id = `msg_out_${++this.counter}`
    this.sent.push({ id, channelId, content, replyTo })
    return id
  }
  async editMessage(channelId: string, messageId: string, content: string): Promise<void> {
    this.edits.push({ channelId, messageId, content })
  }
  async addReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ op: 'add', messageId, emoji })
  }
  async removeOwnReaction(_channelId: string, messageId: string, emoji: string): Promise<void> {
    this.reactions.push({ op: 'remove', messageId, emoji })
  }
  async getChannel(channelId: string): Promise<{ id: string; type: number; parent_id?: string | null }> {
    const channel = this.channels.get(channelId)
    if (!channel) throw new Error('Unknown Channel')
    return channel
  }
}

export class MockSocket implements SocketLike {
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  readonly sent: Array<{ op: number; d: unknown }> = []
  closedWith: number | null = null

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(code?: number): void {
    this.closedWith = code ?? 1000
  }
  /** Server -> client frame. */
  receive(payload: { op: number; d?: unknown; s?: number | null; t?: string | null }): void {
    this.onmessage?.({ data: JSON.stringify({ s: null, t: null, d: null, ...payload }) })
  }
  /** Server closes the connection. */
  drop(code: number, reason = ''): void {
    this.onclose?.({ code, reason })
  }
}

/** Manual clock: callbacks run only when `advance` passes their due time. */
export class FakeTimers implements GatewayTimers {
  now = 0
  private seq = 0
  private readonly pending = new Map<number, { at: number; fn: () => void }>()

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq
    this.pending.set(id, { at: this.now + ms, fn })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number)
  }
  advance(ms: number): void {
    const end = this.now + ms
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.pending.delete(due[0])
      this.now = due[1].at
      due[1].fn()
    }
    this.now = end
  }
}
