import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const BRIDGE_SCRIPT_SOURCE = fileURLToPath(new URL('../../scripts/mcp-bridge.mjs', import.meta.url).href)

/** Beside runtime.json, so `orca bot tools add` keeps one path across plugin updates (the install folder is content-hashed). */
export function defaultBridgeScriptPath(): string {
  return join(homedir(), '.orca-discord-bot-bridge', 'mcp-bridge.mjs')
}

/**
 * Overwrites `target` with the bundled MCP script via temp file + rename. Returns the error
 * instead of throwing: on Windows a running MCP process can hold the old file, which keeps working.
 */
export async function installBridgeScript(target: string, source = BRIDGE_SCRIPT_SOURCE): Promise<string | null> {
  const tmpPath = `${target}.${process.pid}-${Date.now()}.tmp`
  try {
    const content = await readFile(source, 'utf8')
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(tmpPath, content, { encoding: 'utf8' })
    await rename(tmpPath, target)
    return null
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    return err instanceof Error ? err.message : String(err)
  }
}
