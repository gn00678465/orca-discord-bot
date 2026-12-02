export const DISCORD_API_BASE = 'https://discord.com/api/v10'

/** What the bridge engine needs from Discord; the mock in tests implements the same surface. */
export interface DiscordOutbound {
  /** Posts a message; `replyTo` makes it a reply to that message (falls back to plain if it is gone). */
  sendMessage(channelId: string, content: string, replyTo?: string): Promise<string>
  editMessage(channelId: string, messageId: string, content: string): Promise<void>
  addReaction(channelId: string, messageId: string, emoji: string): Promise<void>
  removeOwnReaction(channelId: string, messageId: string, emoji: string): Promise<void>
  getChannel(channelId: string): Promise<{ id: string; type: number; parent_id?: string | null }>
}

export class DiscordApiError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'DiscordApiError'
  }
}

export interface DiscordRestOptions {
  token: string
  fetchImpl?: typeof fetch
  sleepImpl?: (ms: number) => Promise<void>
  now?: () => number
  /** Attempts per call when Discord answers 429. */
  maxAttempts?: number
  log?: (msg: string) => void
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms) as unknown as { unref?: () => void }
    timer.unref?.()
  })
}

/**
 * Rate-limit key: Discord buckets per route with the channel id as the major parameter, so keep
 * the channel id and collapse every other snowflake.
 */
export function routeKey(method: string, path: string): string {
  return `${method} ${path.replace(/(?<!channels)\/\d{15,}/g, '/:id')}`
}

// Bot output must never ping @everyone, roles or users, whatever the model writes.
const NO_MENTIONS = { parse: [] as string[], replied_user: false }

export class DiscordRest implements DiscordOutbound {
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly maxAttempts: number
  private readonly log: (msg: string) => void
  /** route key -> epoch ms before which the bucket is exhausted. */
  private readonly blockedUntil = new Map<string, number>()
  private globalBlockedUntil = 0

  constructor(options: DiscordRestOptions) {
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? fetch
    this.sleep = options.sleepImpl ?? defaultSleep
    this.now = options.now ?? Date.now
    this.maxAttempts = options.maxAttempts ?? 4
    this.log = options.log ?? (() => undefined)
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const key = routeKey(method, path)
    for (let attempt = 1; ; attempt++) {
      const waitMs = Math.max(this.globalBlockedUntil, this.blockedUntil.get(key) ?? 0) - this.now()
      if (waitMs > 0) await this.sleep(waitMs)

      const res = await this.fetchImpl(`${DISCORD_API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bot ${this.token}`,
          'User-Agent': 'DiscordBot (orca-discord-bot-bridge, 0.1.0)',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' })
        },
        body: body === undefined ? undefined : JSON.stringify(body)
      })

      const resetAfter = Number(res.headers.get('X-RateLimit-Reset-After'))
      if (res.headers.get('X-RateLimit-Remaining') === '0' && Number.isFinite(resetAfter)) {
        this.blockedUntil.set(key, this.now() + resetAfter * 1000)
      }

      if (res.status === 429) {
        const payload = (await res.json().catch(() => ({}))) as { retry_after?: number; global?: boolean }
        const retryAfterSec =
          typeof payload.retry_after === 'number' ? payload.retry_after : Number(res.headers.get('Retry-After')) || 1
        const until = this.now() + Math.ceil(retryAfterSec * 1000)
        if (payload.global || res.headers.get('X-RateLimit-Global') === 'true') this.globalBlockedUntil = until
        else this.blockedUntil.set(key, until)
        this.log(`discord 429 on ${key}, retry after ${retryAfterSec}s (attempt ${attempt}/${this.maxAttempts})`)
        if (attempt >= this.maxAttempts) throw new DiscordApiError(429, `Discord rate limited ${key}`)
        continue
      }

      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 200)
        throw new DiscordApiError(res.status, `Discord ${key} → HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
      }
      if (res.status === 204) return undefined as T
      return (await res.json()) as T
    }
  }

  async sendMessage(channelId: string, content: string, replyTo?: string): Promise<string> {
    const msg = await this.request<{ id: string }>('POST', `/channels/${channelId}/messages`, {
      content,
      allowed_mentions: NO_MENTIONS,
      ...(replyTo ? { message_reference: { message_id: replyTo, fail_if_not_exists: false } } : {})
    })
    return msg.id
  }

  async editMessage(channelId: string, messageId: string, content: string): Promise<void> {
    await this.request('PATCH', `/channels/${channelId}/messages/${messageId}`, {
      content,
      allowed_mentions: NO_MENTIONS
    })
  }

  async addReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.request('PUT', `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`)
  }

  async removeOwnReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    await this.request(
      'DELETE',
      `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`
    )
  }

  getChannel(channelId: string): Promise<{ id: string; type: number; parent_id?: string | null }> {
    return this.request('GET', `/channels/${channelId}`)
  }
}
