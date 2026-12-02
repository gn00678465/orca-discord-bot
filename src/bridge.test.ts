import { spawn } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { BRIDGE_SCRIPT_SOURCE, installBridgeScript } from './bot/bridge-script'
import { LocalCallbackServer, type CallbackHandlers } from './bot/callback-server'
import { OrcaWebhookDispatcher, type BotDispatchPayload } from './bot/webhook-dispatcher'

function recordingHandlers() {
  const seen: Array<{ kind: string; input: unknown }> = []
  const handlers: CallbackHandlers = {
    async onProgress(input) {
      seen.push({ kind: 'progress', input })
      return { ok: true }
    },
    async onComplete(input) {
      seen.push({ kind: 'complete', input })
      return { ok: true }
    },
    async onFail(input) {
      seen.push({ kind: 'fail', input })
      return { ok: true }
    },
    async onNotify(input) {
      seen.push({ kind: 'notify', input })
      return { ok: true, delivery: 'new_message', notify_id: 'ntf_1' }
    }
  }
  return { seen, handlers }
}

test('bridge script install copies the bundled script and overwrites a stale copy', async () => {
  const target = join(tmpdir(), `orca-discord-bridge-script-${process.pid}-${Date.now()}`, 'mcp-bridge.mjs')
  const source = await readFile(BRIDGE_SCRIPT_SOURCE, 'utf8')
  assert.equal(await installBridgeScript(target), null)
  assert.equal(await readFile(target, 'utf8'), source)
  await writeFile(target, 'stale')
  assert.equal(await installBridgeScript(target), null)
  assert.equal(await readFile(target, 'utf8'), source)
})

test('bridge script install reports a failed rename instead of throwing', async () => {
  const target = join(tmpdir(), `orca-discord-bridge-script-dir-${process.pid}-${Date.now()}`)
  await mkdir(target, { recursive: true })
  const error = await installBridgeScript(target)
  assert.ok(error)
  assert.equal((await stat(target)).mode & 0o170000, 0o040000, 'the existing entry is left in place')
})

test('callback server: loopback only, 0600 runtime file, wrong bearer rejected', async () => {
  const runtimeFilePath = join(tmpdir(), `orca-discord-bridge-auth-${process.pid}-${Date.now()}`, 'runtime.json')
  const { seen, handlers } = recordingHandlers()
  const server = new LocalCallbackServer({ port: 0, runtimeFilePath, handlers })
  const { callbackUrl, token } = await server.start()
  try {
    assert.match(callbackUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    const runtime = JSON.parse(await readFile(runtimeFilePath, 'utf8')) as { callbackUrl: string; token: string }
    assert.equal(runtime.callbackUrl, callbackUrl)
    assert.equal(runtime.token, token)
    assert.equal((await stat(runtimeFilePath)).mode & 0o777, 0o600)
    assert.equal((await stat(dirname(runtimeFilePath))).mode & 0o777, 0o700)

    const post = (auth: string | undefined) =>
      fetch(`${callbackUrl}/callback/complete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
        body: JSON.stringify({ request_id: 'req_1', answer: 'x' })
      })
    assert.equal((await post(undefined)).status, 401)
    const wrong = token.slice(0, -1) + (token.endsWith('0') ? '1' : '0')
    assert.equal((await post(`Bearer ${wrong}`)).status, 401)
    assert.equal((await post(`Bearer ${token}x`)).status, 401)
    assert.equal((await post(token)).status, 401)
    assert.equal(seen.length, 0, 'no handler may run without the right bearer')
    assert.equal((await post(`Bearer ${token}`)).status, 200)
    assert.equal(seen.length, 1)
  } finally {
    await server.stop()
  }
})

test('stdio MCP script round-trips all four discord_bridge_* tools to the callback server', async () => {
  const runtimeFilePath = join(tmpdir(), `orca-discord-bridge-mcp-${process.pid}-${Date.now()}.json`)
  const { seen, handlers } = recordingHandlers()
  const server = new LocalCallbackServer({ port: 0, runtimeFilePath, handlers })
  await server.start()
  const scriptPath = fileURLToPath(new URL('../scripts/mcp-bridge.mjs', import.meta.url).href)
  const child = spawn('node', [scriptPath], {
    env: { ...process.env, ORCA_DISCORD_BRIDGE_RUNTIME: runtimeFilePath },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  try {
    child.stdout.setEncoding('utf8')
    const responses = new Map<number, Record<string, unknown>>()
    let buffer = ''
    const done = new Promise<void>((resolveDone, rejectDone) => {
      const timer = setTimeout(() => rejectDone(new Error('MCP responses timed out')), 5000)
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          const msg = JSON.parse(line) as { id: number }
          responses.set(msg.id, msg)
        }
        if (responses.size >= 6) {
          clearTimeout(timer)
          resolveDone()
        }
      })
    })
    const calls: Array<[string, Record<string, unknown>]> = [
      ['discord_bridge_report_progress', { request_id: 'req_1', text: 'building', stage: 'Build' }],
      ['discord_bridge_complete', { request_id: 'req_1', answer: 'done' }],
      ['discord_bridge_fail', { request_id: 'req_2', error: 'boom' }],
      ['discord_bridge_notify', { conversation_key: 'conv_1', text: 'later' }]
    ]
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    calls.forEach(([name, args], i) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3 + i, method: 'tools/call', params: { name, arguments: args } })}\n`)
    })
    await done

    const tools = (responses.get(2)?.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name)
    assert.deepEqual(tools, calls.map(([name]) => name))
    for (let id = 3; id <= 6; id++) {
      assert.equal((responses.get(id)?.result as { isError: boolean }).isError, false, `call ${id}`)
    }
    // The script handles calls concurrently, so arrival order is not fixed.
    const byKind = (a: { kind: string }, b: { kind: string }) => a.kind.localeCompare(b.kind)
    assert.deepEqual([...seen].sort(byKind), [
      { kind: 'progress', input: { requestId: 'req_1', text: 'building', stage: 'Build' } },
      { kind: 'complete', input: { requestId: 'req_1', answer: 'done' } },
      { kind: 'fail', input: { requestId: 'req_2', error: 'boom' } },
      { kind: 'notify', input: { conversationKey: 'conv_1', text: 'later' } }
    ].sort(byKind))
  } finally {
    child.stdin.end()
    child.kill('SIGTERM')
    await server.stop()
  }
})

test('webhook dispatcher retries 408/429/5xx, stops on 4xx and never leaks the URL', async () => {
  const secretUrl = 'https://hooks.example/secret_key_should_never_leak'
  const payload: BotDispatchPayload = {
    request_id: 'req_r',
    conversation_key: 'conv_x',
    chat_type: 'dm',
    message_id: '1',
    sender_name: 'owner',
    target_bot: 'Tars',
    text: 'hi',
    received_at: new Date(0).toISOString()
  }
  const logs: string[] = []
  const delays: number[] = []
  const statuses = [408, 429, 503]
  const failing = new OrcaWebhookDispatcher({
    getWebhookUrl: () => secretUrl,
    sleepImpl: async (ms) => void delays.push(ms),
    log: (m) => logs.push(m),
    fetchImpl: (async () => new Response(`upstream ${secretUrl} busy`, { status: statuses.shift()! })) as unknown as typeof fetch
  })
  const res = await failing.dispatch(payload)
  assert.equal(res.accepted, false)
  assert.equal(res.attempts, 3)
  assert.deepEqual(delays, [600, 1800])
  assert.equal(`${res.error}${logs.join('\n')}`.includes('secret_key_should_never_leak'), false)

  let calls = 0
  const network = new OrcaWebhookDispatcher({
    getWebhookUrl: () => secretUrl,
    sleepImpl: async () => undefined,
    fetchImpl: (async () => {
      calls++
      if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: new Error(`connect ${secretUrl}`) })
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch
  })
  assert.equal((await network.dispatch(payload)).accepted, true)

  let badCalls = 0
  const bad = new OrcaWebhookDispatcher({
    getWebhookUrl: () => secretUrl,
    sleepImpl: async () => undefined,
    fetchImpl: (async () => (badCalls++, new Response('nope', { status: 400 }))) as unknown as typeof fetch
  })
  const badRes = await bad.dispatch(payload)
  assert.equal(badRes.accepted, false)
  assert.equal(badCalls, 1)
})
