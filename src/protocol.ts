// The panel <-> worker contract, declared once so src/panel.tsx and src/worker.ts stay typed.
import type { BridgeSnapshot, ConnectionState } from './types'

declare module 'orca' {
  interface PluginRequests {
    'bridge.getSnapshot': { output: BridgeSnapshot }
    /** Stores the Discord bot token in secrets:own; it is never echoed back. */
    'bridge.saveToken': { input: { token: string }; output: BridgeSnapshot }
    'bridge.clearToken': { output: BridgeSnapshot }
    /** 6-digit code, 10 minute TTL, voided after 5 wrong attempts. */
    'bridge.generatePairingCode': { output: { code: string; expiresAt: number } }
    'bridge.revokePairing': { output: BridgeSnapshot }
    'bridge.reconnect': { output: { ok: boolean; state: ConnectionState; error?: string } }
  }

  interface PluginPanelEvents {
    'bridge.snapshot': BridgeSnapshot
  }
}
