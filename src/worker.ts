// Orca trusted-worker entry for Discord Bot Bridge. Structure adapted from aliuda/orca-lark-bot
// (MIT) src/worker.ts; see NOTICE. Runs the Discord Gateway connection and the loopback MCP
// callback server, keeps state in orca.storage and the bot token in orca.secrets.

import type { Disposable, JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { defaultBridgeScriptPath, installBridgeScript } from './bot/bridge-script'
import { LocalCallbackServer } from './bot/callback-server'
import { OrcaWebhookDispatcher, type BotDispatcher } from './bot/webhook-dispatcher'
import { BridgeEngine } from './bridge-engine'
import {
  DiscordGateway,
  GATEWAY_INTENTS,
  MESSAGE_CONTENT_INTENT,
  realTimers,
  type GatewayOptions,
  type GatewayTimers
} from './discord/gateway'
import { DiscordRest, type DiscordOutbound } from './discord/rest'
import { parseAllowedChannelIds } from './guard'
import './protocol'
import { resolveBotRoutes, summarizeBotRoutes } from './routes'
import { BridgeStore, STORAGE_KEYS } from './store'
import {
  DEFAULT_REQUEST_TIMEOUT_SEC,
  MAX_REQUEST_TIMEOUT_SEC,
  MIN_REQUEST_TIMEOUT_SEC,
  type BridgeSettings,
  type BridgeSnapshot,
  type ConnectionSnapshot,
  type ConnectionState,
  type GatewaySession
} from './types'

export const SECRET_BOT_TOKEN = 'discord.botToken'
const STATUS_BAR_ID = 'discord-bridge-status'
/** Seq changes on every event; persist it at most this often, with a catch-up write so it lags at most this long. */
const SESSION_PERSIST_INTERVAL_MS = 5_000

export interface WorkerTestOverrides {
  createGateway?: (options: GatewayOptions) => DiscordGateway
  createRest?: (token: string) => DiscordOutbound
  createDispatcher?: () => BotDispatcher
  runtimeFilePath?: string | null
  /** `null` skips copying the MCP script. */
  bridgeScriptPath?: string | null
  startCallbackServer?: boolean
  now?: () => number
  timers?: GatewayTimers
}

let testOverrides: WorkerTestOverrides | null = null
let activeController: BridgeWorkerController | null = null

export function setWorkerTestOverrides(overrides: WorkerTestOverrides | null): void {
  testOverrides = overrides
}

export function getActiveBridgeController(): BridgeWorkerController | null {
  return activeController
}

function parseSettings(raw: Record<string, JsonValue>): BridgeSettings {
  const str = (key: string, fallback: string): string => (typeof raw[key] === 'string' ? (raw[key] as string) : fallback)
  const num = (key: string, fallback: number): number =>
    typeof raw[key] === 'number' && Number.isFinite(raw[key]) ? (raw[key] as number) : fallback
  return {
    targetBot: str('targetBot', 'MyBot').trim() || 'MyBot',
    webhookUrl: str('webhookUrl', '').trim(),
    botRoutes: str('botRoutes', ''),
    allowedChannelIds: str('allowedChannelIds', ''),
    callbackPort: num('callbackPort', 0),
    requestTimeoutSec: Math.min(
      MAX_REQUEST_TIMEOUT_SEC,
      Math.max(MIN_REQUEST_TIMEOUT_SEC, Math.round(num('requestTimeoutSec', DEFAULT_REQUEST_TIMEOUT_SEC)))
    ),
    autoConnect: typeof raw.autoConnect === 'boolean' ? raw.autoConnect : true,
    requireMention: typeof raw.requireMention === 'boolean' ? raw.requireMention : true
  }
}

export class BridgeWorkerController {
  readonly store: BridgeStore
  readonly engine: BridgeEngine
  private readonly orca: OrcaWorkerApi
  private readonly overrides: WorkerTestOverrides | null
  private readonly disposables: Disposable[] = []
  private settings: BridgeSettings = parseSettings({})
  private token: string | null = null
  private gateway: DiscordGateway | null = null
  private rest: DiscordOutbound | null = null
  private callbackServer: LocalCallbackServer | null = null
  private session: GatewaySession | null = null
  private sessionPersistedAt = 0
  private sessionPersistTimer: unknown = null
  private connection: { state: ConnectionState; since: number; error?: string } = { state: 'unconfigured', since: 0 }
  private bridgeScript: { path: string; error?: string } | undefined
  private stopped = false

  constructor(orca: OrcaWorkerApi, overrides: WorkerTestOverrides | null) {
    this.orca = orca
    this.overrides = overrides
    this.store = new BridgeStore(orca.storage)
    const dispatcher: BotDispatcher =
      overrides?.createDispatcher?.() ??
      new OrcaWebhookDispatcher({
        getWebhookUrl: () => this.settings.webhookUrl,
        log: (msg) => this.orca.log(msg)
      })
    this.engine = new BridgeEngine({
      store: this.store,
      getSettings: () => this.settings,
      getRest: () => this.rest,
      getIdentity: () => ({ botUserId: this.session?.botUserId, applicationId: this.session?.applicationId }),
      getDispatcher: () => dispatcher,
      onChanged: () => this.publish(),
      onNotify: (title, body) => {
        void this.orca.host.call('notifications.show', { title, body }).catch(() => undefined)
      },
      now: overrides?.now,
      log: (msg) => this.orca.log(msg)
    })
  }

  private nowMs(): number {
    return (this.overrides?.now ?? Date.now)()
  }

  getSnapshot(): BridgeSnapshot {
    const { routes } = resolveBotRoutes(this.settings)
    const owner = this.store.getOwnerState()
    const connection: ConnectionSnapshot = {
      ...this.connection,
      botUserId: this.session?.botUserId,
      applicationId: this.session?.applicationId,
      callbackUrl: this.callbackServer?.getCallbackUrl() ?? undefined
    }
    return JSON.parse(
      JSON.stringify({
        connection,
        targetBot: this.settings.targetBot,
        hasToken: Boolean(this.token),
        webhookConfigured: this.hasWebhook(),
        routes: summarizeBotRoutes(routes),
        allowedChannelIds: parseAllowedChannelIds(this.settings.allowedChannelIds),
        requestTimeoutSec: this.settings.requestTimeoutSec,
        ownerPaired: Boolean(owner.ownerUserId),
        pendingCodeExpiresAt: owner.pendingCode?.expiresAt,
        stats: this.engine.getStats(),
        bridgeScript: this.bridgeScript
      } satisfies BridgeSnapshot)
    ) as BridgeSnapshot
  }

  private publish(): void {
    const snap = this.getSnapshot()
    this.orca.panels.post('bridge.snapshot', snap)
    const { state } = snap.connection
    const error = [snap.connection.error, snap.bridgeScript?.error && `MCP 腳本複製失敗：${snap.bridgeScript.error}`]
      .filter(Boolean)
      .join('；')
    const inFlight = snap.stats.inFlight
    const view: Record<ConnectionState, { text: string; tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' }> = {
      unconfigured: { text: 'Discord: Setup', tone: 'neutral' },
      offline: { text: 'Discord: Offline', tone: 'neutral' },
      connecting: { text: 'Discord: Connecting…', tone: 'warning' },
      connected: inFlight > 0 ? { text: `Discord: ${inFlight} running`, tone: 'accent' } : { text: 'Discord: Online', tone: 'success' },
      error: { text: 'Discord: Error', tone: 'danger' }
    }
    void this.orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        ...view[state],
        tooltip: error ? `Discord Bot Bridge (${state}): ${error}` : `Discord Bot Bridge → ${snap.targetBot} (${state})`
      })
      .catch(() => undefined)
  }

  private setConnection(state: ConnectionState, error?: string): void {
    this.connection = { state, since: this.nowMs(), error }
    this.publish()
  }

  private async reloadConfig(): Promise<void> {
    this.settings = parseSettings(await this.orca.settings.get())
    this.token = (await this.orca.secrets.get(SECRET_BOT_TOKEN))?.trim() || null
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.reloadConfig()
    await this.installBridgeScript()
    const stored = await this.orca.storage.get(STORAGE_KEYS.gateway)
    this.session = stored && typeof stored === 'object' && !Array.isArray(stored) ? (stored as unknown as GatewaySession) : null
    await this.engine.initialize()
    this.registerHandlers()

    this.disposables.push(
      this.orca.settings.onDidChange(() => {
        void this.reloadConfig().then(async () => {
          if (this.settings.autoConnect && this.hasWebhook()) await this.ensureCallbackServer()
          // Intents are fixed at IDENTIFY, so a requireMention change needs a new session.
          if (this.gateway && this.gateway.intents !== this.intents()) this.connect()
          this.publish()
        })
      })
    )

    // Skipped when autoConnect is off so an offline `orca plugin check` never clobbers a live runtime.json.
    if (this.overrides?.startCallbackServer === true || (this.settings.autoConnect && this.hasWebhook())) {
      await this.ensureCallbackServer()
    }
    if (this.settings.autoConnect && this.token) this.connect()
    else this.setConnection(this.token ? 'offline' : 'unconfigured')
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const d of this.disposables) d.dispose()
    this.disposables.length = 0
    this.engine.dispose()
    this.disconnect()
    await this.persistSession(true)
    if (this.callbackServer) {
      await this.callbackServer.stop().catch(() => undefined)
      this.callbackServer = null
    }
  }

  /** Every start, so a plugin update refreshes the copy; failure keeps the old copy and never blocks startup. */
  private async installBridgeScript(): Promise<void> {
    const path = this.overrides?.bridgeScriptPath === undefined ? defaultBridgeScriptPath() : this.overrides.bridgeScriptPath
    if (path === null) return
    const error = await installBridgeScript(path)
    if (error) this.orca.log(`could not copy mcp-bridge.mjs to ${path}: ${error}`)
    this.bridgeScript = error ? { path, error } : { path }
  }

  private hasWebhook(): boolean {
    return resolveBotRoutes(this.settings).routes.some((r) => r.webhookUrl.length > 0)
  }

  private async ensureCallbackServer(): Promise<void> {
    if (this.overrides?.startCallbackServer === false || this.stopped || this.callbackServer) return
    const server = new LocalCallbackServer({
      port: this.settings.callbackPort,
      runtimeFilePath: this.overrides?.runtimeFilePath,
      handlers: {
        onProgress: (input) => this.engine.handleBotProgress(input),
        onComplete: (input) => this.engine.handleBotComplete(input),
        onFail: (input) => this.engine.handleBotFail(input),
        onNotify: (input) => this.engine.handleBotNotify(input)
      },
      log: (msg) => this.orca.log(msg)
    })
    await server.start()
    if (this.stopped) {
      await server.stop().catch(() => undefined)
      return
    }
    this.callbackServer = server
  }

  private async persistSession(force: boolean): Promise<void> {
    const timers = this.overrides?.timers ?? realTimers
    const waitMs = this.sessionPersistedAt + SESSION_PERSIST_INTERVAL_MS - this.nowMs()
    if (!force && waitMs > 0) {
      // A skipped seq would otherwise stay unwritten while the Gateway is quiet.
      this.sessionPersistTimer ??= timers.setTimeout(() => {
        this.sessionPersistTimer = null
        void this.persistSession(true)
      }, waitMs)
      return
    }
    if (this.sessionPersistTimer !== null) timers.clearTimeout(this.sessionPersistTimer)
    this.sessionPersistTimer = null
    this.sessionPersistedAt = this.nowMs()
    const value = this.session ? (JSON.parse(JSON.stringify(this.session)) as JsonValue) : null
    await (value ? this.orca.storage.set(STORAGE_KEYS.gateway, value) : this.orca.storage.delete(STORAGE_KEYS.gateway)).catch(
      () => undefined
    )
  }

  private intents(): number {
    return this.settings.requireMention ? GATEWAY_INTENTS : GATEWAY_INTENTS | MESSAGE_CONTENT_INTENT
  }

  /**
   * (Re)starts the Gateway from the stored session, so a restart RESUMEs when Discord allows it.
   * A session opened with other intents is dropped: RESUME would keep its old intents.
   */
  connect(): { ok: boolean; state: ConnectionState; error?: string } {
    this.disconnect()
    if (!this.token) {
      this.setConnection('unconfigured', '請先在 Discord Bot 面板儲存 bot token')
      return { ok: false, state: 'unconfigured', error: this.connection.error }
    }
    const token = this.token
    const intents = this.intents()
    if (this.session && (this.session.intents ?? GATEWAY_INTENTS) !== intents) {
      this.session = null
      void this.persistSession(true)
    }
    this.rest = this.overrides?.createRest?.(token) ?? new DiscordRest({ token, log: (msg) => this.orca.log(msg) })
    const options: GatewayOptions = {
      token,
      session: this.session,
      intents,
      onMessage: (msg, edited) => {
        void this.engine.handleIncomingMessage(msg, edited).catch((err) => {
          this.orca.log(`handling Discord message failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      onStatus: (state, error) => {
        if (this.stopped) return
        this.setConnection(state, error)
        if (state === 'connected') {
          void this.engine.deliverPendingTimeouts().catch((err) => {
            this.orca.log(`posting pending timeouts failed: ${err instanceof Error ? err.message : String(err)}`)
          })
        }
      },
      onSession: (session) => {
        const changed = session?.sessionId !== this.session?.sessionId
        this.session = session
        void this.persistSession(changed)
      },
      log: (msg) => this.orca.log(msg)
    }
    this.gateway = this.overrides?.createGateway?.(options) ?? new DiscordGateway(options)
    this.gateway.start()
    return { ok: true, state: this.connection.state }
  }

  private disconnect(): void {
    if (!this.gateway) return
    const gateway = this.gateway
    this.gateway = null
    gateway.stop()
    this.rest = null
  }

  private registerHandlers(): void {
    this.disposables.push(
      this.orca.panels.handle('bridge.getSnapshot', async () => {
        await this.reloadConfig()
        return this.getSnapshot()
      }),
      this.orca.panels.handle('bridge.saveToken', async ({ token }) => {
        const trimmed = token.trim()
        if (!trimmed) throw Object.assign(new Error('Bot token cannot be empty'), { code: 'invalid_params' })
        const changed = trimmed !== this.token
        await this.orca.secrets.set(SECRET_BOT_TOKEN, trimmed)
        this.token = trimmed
        if (changed) {
          // A session belongs to the token that identified it.
          this.session = null
          await this.persistSession(true)
        }
        if (changed || this.connection.state !== 'connected') this.connect()
        return this.getSnapshot()
      }),
      this.orca.panels.handle('bridge.clearToken', async () => {
        await this.orca.secrets.delete(SECRET_BOT_TOKEN)
        this.token = null
        this.disconnect()
        this.session = null
        await this.persistSession(true)
        this.setConnection('unconfigured')
        return this.getSnapshot()
      }),
      this.orca.panels.handle('bridge.generatePairingCode', () => this.engine.createPairingCode()),
      this.orca.panels.handle('bridge.revokePairing', async () => {
        await this.engine.revokeOwnerPairing()
        return this.getSnapshot()
      }),
      this.orca.panels.handle('bridge.reconnect', async () => {
        await this.reloadConfig()
        return this.connect()
      }),
      this.orca.commands.register('discord-bot-bridge.reconnect', async () => {
        await this.reloadConfig()
        const res = this.connect()
        return res.ok ? 'Discord Bot Bridge reconnecting' : `Reconnect failed: ${res.error}`
      }),
      this.orca.commands.register('discord-bot-bridge.generate-pairing-code', async () => {
        const { code } = await this.engine.createPairingCode()
        return `Pairing code (valid 10 min): ${code}. DM the bot "/pair ${code}" in Discord.`
      }),
      this.orca.commands.register('discord-bot-bridge.status', () => {
        const s = this.getSnapshot()
        return `State=${s.connection.state}, Bot=${s.targetBot}, Routes=${s.routes.length}, Owner=${
          s.ownerPaired ? 'paired' : 'unpaired'
        }, Requests=${s.stats.totalRequests}, InFlight=${s.stats.inFlight}`
      })
    )
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeController) await activeController.stop()
  const controller = new BridgeWorkerController(orca, testOverrides)
  activeController = controller
  await controller.start()
}

export async function deactivate(): Promise<void> {
  if (!activeController) return
  const ctrl = activeController
  activeController = null
  await ctrl.stop()
}
