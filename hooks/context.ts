import type { ApiMessage } from './convert.js'

// An agent's conversation as the provider sees it once it outgrows the threshold: the task message,
// a rolling summary of everything up to `covered`, and the messages after it verbatim.
export type Summary = { text: string; covered: number; anchor: string }

// Identifies the last message a summary covers, so a transcript the engine rewrote is noticed.
export function anchorOf(messages: readonly ApiMessage[], covered: number): string {
  let hash = 0x811c9dc5
  for (const char of JSON.stringify(messages[covered - 1] ?? null)) {
    hash ^= char.charCodeAt(0)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16)
}

type Block = { type: string; [key: string]: unknown }

// A rough token count (four characters a token), used only to decide when to summarise.
export const estimateTokens = (system: string, messages: readonly ApiMessage[]): number =>
  Math.ceil((system.length + JSON.stringify(messages).length) / 4)

// The view the provider is sent: unchanged without a summary, or when the transcript no longer holds
// what the summary covered (the engine rewrote it).
export function viewOf(messages: readonly ApiMessage[], summary: Summary | null): ApiMessage[] {
  const task = messages[0]
  if (!summary || !task || summary.covered > messages.length || summary.covered < 1 || anchorOf(messages, summary.covered) !== summary.anchor) {
    return [...messages]
  }
  const note = {
    type: 'text',
    text: `The work on this task so far is summarised below; earlier messages were condensed to fit the context. Continue from where it left off.\n\n${summary.text}`,
  }
  const taskBlocks: Block[] = typeof task.content === 'string' ? [{ type: 'text', text: task.content }] : [...(task.content as Block[])]
  const rest = messages.slice(summary.covered)
  const head: ApiMessage = { role: 'user', content: [...taskBlocks, note] }
  // A view must alternate roles from the task message on; the first kept message is an assistant's.
  return rest[0]?.role === 'assistant' ? [head, ...rest] : [head, { role: 'assistant', content: 'Continuing.' }, ...rest]
}

// Where to cut: the start of the newest run of messages that fits in `keepTokens`, moved to an
// assistant message so no tool result is separated from its call. Null when nothing worth summarising
// lies between `from` and the cut.
export function cutPoint(messages: readonly ApiMessage[], from: number, keepTokens: number): number | null {
  let kept = 0
  let cut = messages.length
  while (cut > from && kept + estimateTokens('', [messages[cut - 1] as ApiMessage]) <= keepTokens) {
    kept += estimateTokens('', [messages[cut - 1] as ApiMessage])
    cut--
  }
  while (cut < messages.length && messages[cut]?.role !== 'assistant') cut++
  return cut - from >= 2 && cut < messages.length ? cut : null
}

const MAX_RESULT = 6000

const blockText = (block: Block): string => {
  switch (block.type) {
    case 'text':
      return String(block.text)
    case 'tool_use':
      return `[called ${String(block.name)} ${JSON.stringify(block.input ?? {})}]`
    case 'tool_result': {
      const content = block.content
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? (content as Block[]).map(b => (b.type === 'text' ? String(b.text) : `[${b.type}]`)).join('\n')
            : ''
      const clipped = text.length > MAX_RESULT ? `${text.slice(0, MAX_RESULT)}\n[… ${text.length - MAX_RESULT} more characters]` : text
      return `[result${block.is_error === true ? ' (error)' : ''}]\n${clipped}`
    }
    default:
      return `[${block.type}]`
  }
}

// Messages from..to as text for the summariser, with long tool results clipped.
export function transcriptOf(messages: readonly ApiMessage[], from: number, to: number): string {
  return messages
    .slice(from, to)
    .map(m => `## ${m.role}\n${typeof m.content === 'string' ? m.content : (m.content as Block[]).map(blockText).join('\n')}`)
    .join('\n\n')
}
