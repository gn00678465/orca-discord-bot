// Discord Bot panel: bot token, owner pairing and connection status. Everything else lives in
// Orca Settings → Plugins → Discord Bot Bridge.
import {
  atom,
  Badge,
  Button,
  Callout,
  Code,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'
import './protocol'
import type { BridgeSnapshot } from './types'

const snapshot = atom<BridgeSnapshot | null>(null)
const tokenDraft = atom('')
const pairingCode = atom<string | null>(null)
const error = atom<string | null>(null)

async function run(fn: () => Promise<void>): Promise<void> {
  set(error, null)
  try {
    await fn()
  } catch (err) {
    set(error, err instanceof Error ? err.message : String(err))
  }
}

const saveToken = (): Promise<void> =>
  run(async () => {
    set(snapshot, await plugin.request('bridge.saveToken', { token: read(tokenDraft) }))
    set(tokenDraft, '')
  })

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('bridge.snapshot', (s) => set(snapshot, s)))
  void run(async () => set(snapshot, await plugin.request('bridge.getSnapshot')))
}

const TONE = { connected: 'success', connecting: 'warning', error: 'danger', offline: 'neutral', unconfigured: 'neutral' } as const

export default function Panel() {
  const s = read(snapshot)
  const code = read(pairingCode)
  const err = read(error)
  if (!s) return <Text muted>Loading…</Text>
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Discord Bot</Heading>
        <Badge tone={TONE[s.connection.state]}>{s.connection.state}</Badge>
      </Row>
      {s.connection.error ? <Callout tone="danger">{s.connection.error}</Callout> : null}
      {err ? <Callout tone="danger">{err}</Callout> : null}
      {s.bridgeScript?.error ? (
        <Callout tone="warning">
          MCP 腳本沒有更新到 {s.bridgeScript.path}：{s.bridgeScript.error}
        </Callout>
      ) : null}
      <KeyValue
        items={[
          { label: 'Bot token', value: s.hasToken ? 'saved' : 'missing' },
          { label: 'Owner', value: s.ownerPaired ? 'paired' : 'not paired' },
          { label: 'Webhook', value: s.webhookConfigured ? s.routes.filter((r) => r.webhookConfigured).map((r) => r.name).join(', ') : 'missing' },
          { label: 'Channels', value: String(s.allowedChannelIds.length) },
          { label: 'In flight', value: String(s.stats.inFlight) },
          ...(s.bridgeScript ? [{ label: 'MCP script', value: s.bridgeScript.path }] : [])
        ]}
      />
      <Input
        label="Discord bot token"
        type="password"
        value={read(tokenDraft)}
        placeholder={s.hasToken ? 'Paste a new token to replace it' : 'Paste the bot token'}
        onChange={(v) => set(tokenDraft, v)}
        onSubmit={saveToken}
      />
      <Row gap="xs" wrap>
        <Button onPress={saveToken} disabled={!read(tokenDraft).trim()}>
          Save token
        </Button>
        <Button variant="outline" onPress={() => run(async () => void (await plugin.request('bridge.reconnect')))}>
          Reconnect
        </Button>
        {s.hasToken ? (
          <Button variant="ghost" tone="danger" onPress={() => run(async () => set(snapshot, await plugin.request('bridge.clearToken')))}>
            Clear token
          </Button>
        ) : null}
      </Row>
      <Row gap="xs" wrap>
        <Button
          variant="outline"
          onPress={() => run(async () => set(pairingCode, (await plugin.request('bridge.generatePairingCode')).code))}
        >
          Generate pairing code
        </Button>
        {s.ownerPaired ? (
          <Button variant="ghost" tone="danger" onPress={() => run(async () => set(snapshot, await plugin.request('bridge.revokePairing')))}>
            Revoke owner
          </Button>
        ) : null}
      </Row>
      {code ? (
        <Text>
          DM the bot <Code>/pair {code}</Code> within 10 minutes.
        </Text>
      ) : null}
    </Stack>
  )
}
