/** Default seconds before an unanswered Bot request times out (10 minutes). */
export const DEFAULT_REQUEST_TIMEOUT_SEC = 600
export const MIN_REQUEST_TIMEOUT_SEC = 5
export const MAX_REQUEST_TIMEOUT_SEC = 3600

export type BridgeRequestStatus = 'received' | 'dispatched' | 'completed' | 'failed' | 'timeout' | 'posted'
export type BridgeRequestOutcome = 'completed' | 'failed' | 'timeout'

/**
 * `request`: a Discord message that woke an Orca Bot (bound to `request_id`).
 * `notify`: a proactive Bot -> Discord push via `discord_bridge_notify` (bound to `conversation_key` only).
 */
export type BridgeRecordKind = 'request' | 'notify'

export type ChatType = 'dm' | 'guild'

export type ConnectionState = 'unconfigured' | 'offline' | 'connecting' | 'connected' | 'error'

export interface BridgeSettings {
  targetBot: string
  webhookUrl: string
  botRoutes: string
  allowedChannelIds: string
  callbackPort: number
  requestTimeoutSec: number
  autoConnect: boolean
  /** false: the Owner's unmentioned messages in allowlisted channels also wake the bot (needs MESSAGE_CONTENT). */
  requireMention: boolean
}

export interface BotRouteEntry {
  name: string
  webhookUrl: string
  isDefault: boolean
}

export interface BotRouteSummary {
  name: string
  webhookConfigured: boolean
  webhookUrlPreview: string
  isDefault: boolean
}

export interface ProgressEntry {
  at: number
  stage?: string
  text: string
}

export interface BridgeRequestRecord {
  requestId: string
  kind?: BridgeRecordKind
  messageId: string
  channelId: string
  chatType: ChatType
  conversationKey: string
  authorId: string
  senderName?: string
  rawText: string
  promptText: string
  targetBot: string
  status: BridgeRequestStatus
  outcome?: BridgeRequestOutcome
  progressMessageId?: string
  reacted?: boolean
  progressHistory: ProgressEntry[]
  finalAnswer?: string
  errorMessage?: string
  /** Set when complete/fail arrived after the request timed out and was posted as a new message. */
  deliveredLate?: boolean
  createdAt: number
  updatedAt: number
  dispatchedAt?: number
  completedAt?: number
  postedAt?: number
  deadlineAt: number
}

export interface ConversationBinding {
  conversationKey: string
  /** `discord|<application id>`: a binding made under another Discord app is never messaged. */
  appScope: string
  channelId: string
  chatType: ChatType
  /** Allowlisted channel that admitted this conversation (the thread's parent, or the channel itself). */
  allowedVia?: string
  targetBot: string
  lastRequestId: string
  lastMessageId: string
  createdAt: number
  updatedAt: number
}

export interface PendingPairingCode {
  code: string
  createdAt: number
  expiresAt: number
  attempts: number
  maxAttempts: number
}

export interface OwnerPairingState {
  ownerUserId?: string
  ownerDmChannelId?: string
  pairedAt?: number
  pendingCode?: PendingPairingCode
}

/** What survives a worker restart so the Gateway can RESUME instead of spending an IDENTIFY. */
export interface GatewaySession {
  sessionId: string
  resumeUrl: string
  seq: number | null
  /** READY is not replayed on RESUME, so the bot identity has to survive with the session. */
  botUserId: string
  applicationId: string
  /** Intents of the IDENTIFY that opened this session; a RESUME cannot change them. Absent: GATEWAY_INTENTS. */
  intents?: number
}

export interface ConnectionSnapshot {
  state: ConnectionState
  since: number
  error?: string
  botUserId?: string
  applicationId?: string
  callbackUrl?: string
}

export interface BridgeSnapshot {
  connection: ConnectionSnapshot
  targetBot: string
  hasToken: boolean
  webhookConfigured: boolean
  routes: BotRouteSummary[]
  allowedChannelIds: string[]
  requestTimeoutSec: number
  ownerPaired: boolean
  pendingCodeExpiresAt?: number
  stats: { totalRequests: number; inFlight: number; notifications: number }
  /** Stable copy of scripts/mcp-bridge.mjs for `orca bot tools add`; `error` when the last copy failed. */
  bridgeScript?: { path: string; error?: string }
}
