import type { ProgressEntry } from '../types'

/** Discord's hard limit on `content`. */
export const DISCORD_MESSAGE_LIMIT = 2000
/** Total reply budget, same as the Lark version's card body (src/lark/cards.ts:86). */
export const MAX_REPLY_CHARS = 12000
export const TRUNCATION_MARK = '\n…（內容過長，已截斷）'

function truncate(text: string, maxLen: number): string {
  const clean = text.trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

/**
 * Splits a reply into Discord messages of at most `limit` UTF-16 units (which never exceeds the
 * character count Discord enforces). Prefers cutting at the last newline, then the last space,
 * and never splits a surrogate pair. Text beyond `MAX_REPLY_CHARS` is cut and marked.
 */
export function splitMessage(text: string, limit = DISCORD_MESSAGE_LIMIT): string[] {
  let rest = text.trim()
  if (rest.length > MAX_REPLY_CHARS) {
    rest = rest.slice(0, MAX_REPLY_CHARS - TRUNCATION_MARK.length) + TRUNCATION_MARK
  }
  const chunks: string[] = []
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = window.lastIndexOf('\n')
    if (cut < limit / 2) cut = window.lastIndexOf(' ')
    if (cut < limit / 2) cut = limit
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut--
    const head = rest.slice(0, cut).trimEnd()
    if (head) chunks.push(head)
    rest = rest.slice(cut).replace(/^[\n ]/, '')
  }
  if (rest.trim()) chunks.push(rest)
  return chunks.length > 0 ? chunks : ['（空白回覆）']
}

export type ProgressStage = 'received' | 'processing' | 'completed' | 'failed' | 'timeout'

const STAGE_TITLE: Record<ProgressStage, string> = {
  received: '⏳ 已收到，正在交給',
  processing: '⚙️ 處理中：',
  completed: '✅ 完成：',
  failed: '❌ 失敗：',
  timeout: '⌛ 逾時：'
}

/** The single editable progress message for one request; always within one Discord message. */
export function renderProgress(params: {
  stage: ProgressStage
  botName: string
  requestId: string
  progressHistory?: readonly ProgressEntry[]
  errorMessage?: string
}): string {
  const lines = [`**${STAGE_TITLE[params.stage]} ${params.botName}**`]
  if (params.stage === 'processing') {
    for (const entry of (params.progressHistory ?? []).slice(-5)) {
      lines.push(`- ${entry.stage ? `**${truncate(entry.stage, 40)}**：` : ''}${truncate(entry.text, 300)}`)
    }
  } else if (params.stage === 'completed') {
    lines.push('回覆在下方。')
  } else if (params.stage === 'failed' || params.stage === 'timeout') {
    lines.push(truncate(params.errorMessage ?? '未知錯誤', 1500))
  }
  lines.push(`-# request \`${params.requestId}\``)
  return truncate(lines.join('\n'), DISCORD_MESSAGE_LIMIT)
}
