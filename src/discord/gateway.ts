import type { ConnectionState, GatewaySession } from '../types'

export const GATEWAY_URL = 'wss://gateway.discord.gg'
const GATEWAY_QUERY = '/?v=10&encoding=json'

/** GUILD_MESSAGES | DIRECT_MESSAGES. No MESSAGE_CONTENT: DMs and @mentions still carry content. */
export const GATEWAY_INTENTS = (1 << 9) | (1 << 12)
/** Privileged: content of unmentioned guild messages. Unless enabled in the Developer Portal, IDENTIFY with it closes 4014. */
export const MESSAGE_CONTENT_INTENT = 1 << 15
export const DISALLOWED_INTENT_ERROR =
  'Discord 拒絕了 Message Content Intent（4014）。到 Developer Portal → Bot → Privileged Gateway Intents 打開 Message Content Intent，或把 plugin 設定 requireMention 改回 true（需要 @bot）。'

/** Close codes after which reconnecting cannot help (bad token, intents, version, sharding). */
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014])
/** Close codes that end the session: reconnect with a fresh IDENTIFY. */
const SESSION_ENDING_CLOSE_CODES = new Set([4007, 4009])
/**
 * Our own close code. Closing with 1000/1001 would invalidate the session; any 4xxx keeps it
 * resumable, which is what a worker restart needs.
 */
const RESUMABLE_CLOSE = 4000
const MAX_BACKOFF_MS = 60_000

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code: number; reason: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export interface GatewayTimers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** Raw MESSAGE_CREATE / MESSAGE_UPDATE `d`, only the fields the bridge reads. */
export interface DiscordMessagePayload {
  id: string
  channel_id: string
  guild_id?: string
  type: number
  content: string
  webhook_id?: string
  author: { id: string; username?: string; global_name?: string | null; bot?: boolean }
  mentions?: Array<{ id: string }>
}

export interface GatewayOptions {
  token: string
  session?: GatewaySession | null
  /** Defaults to GATEWAY_INTENTS. */
  intents?: number
  onMessage: (msg: DiscordMessagePayload, edited: boolean) => void
  onStatus: (state: ConnectionState, error?: string) => void
  /** Called whenever session id, resume URL or seq change; null once the session is gone. */
  onSession: (session: GatewaySession | null) => void
  createSocket?: (url: string) => SocketLike
  timers?: GatewayTimers
  random?: () => number
  log?: (msg: string) => void
}

export const realTimers: GatewayTimers = {
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms) as unknown as { unref?: () => void }
    t.unref?.()
    return t
  },
  clearTimeout: (h) => clearTimeout(h as number)
}

/**
 * Discord Gateway v10 client (JSON encoding): HELLO -> IDENTIFY or RESUME, heartbeats with
 * zombie detection, RECONNECT, INVALID_SESSION, and exponential backoff between connections.
 */
export class DiscordGateway {
  readonly intents: number
  private readonly opts: GatewayOptions
  private readonly timers: GatewayTimers
  private readonly random: () => number
  private readonly log: (msg: string) => void
  private session: GatewaySession | null
  private socket: SocketLike | null = null
  private heartbeatTimer: unknown = null
  private reconnectTimer: unknown = null
  private acked = true
  /** Seq seen before READY created the session (READY itself carries s=1). */
  private pendingSeq: number | null = null
  private backoffAttempt = 0
  private stopped = true

  constructor(opts: GatewayOptions) {
    this.opts = opts
    this.session = opts.session ? { ...opts.session } : null
    this.intents = opts.intents ?? GATEWAY_INTENTS
    this.timers = opts.timers ?? realTimers
    this.random = opts.random ?? Math.random
    this.log = opts.log ?? (() => undefined)
  }

  getSession(): GatewaySession | null {
    return this.session ? { ...this.session } : null
  }

  start(): void {
    this.stopped = false
    this.connect()
  }

  /** Closes without ending the Discord session, so the next start can RESUME. */
  stop(): void {
    this.stopped = true
    this.clearReconnect()
    this.dropSocket()
    this.opts.onStatus('offline')
  }

  private connect(): void {
    this.reconnectTimer = null
    if (this.stopped) return
    const base = this.session?.resumeUrl || GATEWAY_URL
    const url = `${base.replace(/\/+$/, '')}${GATEWAY_QUERY}`
    this.opts.onStatus('connecting')
    const create = this.opts.createSocket ?? ((u: string) => new WebSocket(u) as unknown as SocketLike)
    let socket: SocketLike
    try {
      socket = create(url)
    } catch (err) {
      this.log(`gateway socket failed: ${err instanceof Error ? err.message : String(err)}`)
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    this.acked = true
    socket.onmessage = (ev) => {
      if (this.socket === socket) this.handlePayload(ev.data)
    }
    socket.onclose = (ev) => {
      if (this.socket === socket) this.handleClose(ev.code, ev.reason)
    }
    socket.onerror = () => {
      // A close event always follows; reconnect is decided there.
    }
  }

  private send(payload: unknown): void {
    this.socket?.send(JSON.stringify(payload))
  }

  private handlePayload(raw: unknown): void {
    let msg: { op: number; d: unknown; s?: number | null; t?: string | null }
    try {
      msg = JSON.parse(String(raw))
    } catch {
      return
    }
    if (typeof msg.s === 'number' && this.session) {
      this.session.seq = msg.s
      this.opts.onSession(this.getSession())
    } else if (typeof msg.s === 'number') {
      this.pendingSeq = msg.s
    }

    switch (msg.op) {
      case 10: {
        const interval = (msg.d as { heartbeat_interval: number }).heartbeat_interval
        this.startHeartbeat(interval)
        if (this.session) {
          this.send({ op: 6, d: { token: this.opts.token, session_id: this.session.sessionId, seq: this.session.seq } })
        } else {
          this.send({
            op: 2,
            d: {
              token: this.opts.token,
              intents: this.intents,
              properties: { os: 'orca', browser: 'orca-discord-bot-bridge', device: 'orca-discord-bot-bridge' }
            }
          })
        }
        return
      }
      case 11:
        this.acked = true
        return
      case 1:
        this.sendHeartbeat()
        return
      case 7:
        this.log('gateway asked to reconnect')
        this.reconnect(0)
        return
      case 9:
        if (msg.d !== true) this.endSession()
        this.log(`gateway invalid session (resumable=${msg.d === true})`)
        // Discord asks for a random 1-5 s wait before identifying again.
        this.reconnect(1000 + Math.floor(this.random() * 4000))
        return
      case 0:
        this.handleDispatch(msg.t ?? '', msg.d)
    }
  }

  private handleDispatch(type: string, data: unknown): void {
    if (type === 'READY') {
      const d = data as {
        session_id: string
        resume_gateway_url: string
        user: { id: string }
        application: { id: string }
      }
      this.session = {
        sessionId: d.session_id,
        resumeUrl: d.resume_gateway_url,
        seq: this.pendingSeq,
        botUserId: d.user.id,
        applicationId: d.application.id,
        intents: this.intents
      }
      this.pendingSeq = null
      this.backoffAttempt = 0
      this.opts.onSession(this.getSession())
      this.opts.onStatus('connected')
    } else if (type === 'RESUMED') {
      this.backoffAttempt = 0
      this.opts.onStatus('connected')
    } else if (type === 'MESSAGE_CREATE') {
      this.opts.onMessage(data as DiscordMessagePayload, false)
    } else if (type === 'MESSAGE_UPDATE') {
      // An update can be partial (e.g. an embed unfurl without content or author); only full ones are judged.
      const d = data as Partial<DiscordMessagePayload>
      const full = typeof d.id === 'string' && typeof d.channel_id === 'string' && typeof d.type === 'number'
      if (full && typeof d.content === 'string' && typeof d.author?.id === 'string') this.opts.onMessage(d as DiscordMessagePayload, true)
    }
  }

  private handleClose(code: number, reason: string): void {
    this.socket = null
    this.stopHeartbeat()
    if (this.stopped) return
    if (FATAL_CLOSE_CODES.has(code)) {
      this.endSession()
      this.opts.onStatus(
        'error',
        code === 4014 ? DISALLOWED_INTENT_ERROR : `Discord closed the gateway (${code}${reason ? ` ${reason}` : ''}); check the token and intents`
      )
      return
    }
    if (SESSION_ENDING_CLOSE_CODES.has(code)) this.endSession()
    this.log(`gateway closed (${code}); reconnecting`)
    this.scheduleReconnect()
  }

  private endSession(): void {
    if (!this.session) return
    this.session = null
    this.opts.onSession(null)
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat()
    const beat = (): void => {
      if (!this.acked) {
        // No ACK since the last beat: the connection is a zombie.
        this.log('gateway heartbeat not acknowledged; reconnecting')
        this.reconnect(0)
        return
      }
      this.sendHeartbeat()
      this.heartbeatTimer = this.timers.setTimeout(beat, intervalMs)
    }
    this.heartbeatTimer = this.timers.setTimeout(beat, Math.floor(intervalMs * this.random()))
  }

  private sendHeartbeat(): void {
    this.acked = false
    this.send({ op: 1, d: this.session?.seq ?? this.pendingSeq })
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) this.timers.clearTimeout(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private dropSocket(): void {
    const socket = this.socket
    this.socket = null
    this.stopHeartbeat()
    if (socket) {
      socket.onmessage = null
      socket.onclose = null
      try {
        socket.close(RESUMABLE_CLOSE)
      } catch {
        // Already closed.
      }
    }
  }

  private reconnect(delayMs: number): void {
    this.dropSocket()
    this.clearReconnect()
    if (this.stopped) return
    this.reconnectTimer = this.timers.setTimeout(() => this.connect(), delayMs)
  }

  private scheduleReconnect(): void {
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** this.backoffAttempt)
    this.backoffAttempt++
    this.clearReconnect()
    this.reconnectTimer = this.timers.setTimeout(() => this.connect(), delay)
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) this.timers.clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }
}
