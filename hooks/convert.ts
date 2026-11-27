import type { Api } from './catalog.js'

type Json = Record<string, unknown>
type Block = Json & { type: string }
export type ApiMessage = { role: 'user' | 'assistant'; content: string | readonly Block[] }
export type ToolDef = { name: string; description: string; parameters: Json }
export type Media = { images: boolean; pdf: boolean }

// What a provider needs back with a later request, by the first tool call id of the step that made it.
export type ReasoningMemory = Map<string, unknown>

export type Chunk =
  | { kind: 'text'; index: number; text: string }
  | { kind: 'thinking'; index: number; text: string }
  | { kind: 'tool'; index: number; id: string; name: string }
  | { kind: 'input'; index: number; json: string }

export type StepUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

export type StepOutcome = {
  answer: string
  toolUses: { id: string; name: string; input: unknown }[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens'
  usage: StepUsage | null
  reasoning: unknown
  billing: string | null
}

type Attachment = { kind: 'image' | 'pdf'; mediaType: string; data: string }

const blocksOf = (content: ApiMessage['content']): readonly Block[] =>
  typeof content === 'string' ? [{ type: 'text', text: content }] : content

const textOf = (blocks: readonly Block[]): string =>
  blocks
    .filter(b => b.type === 'text')
    .map(b => String(b.text))
    .join('\n\n')

const attachmentOf = (block: Block): Attachment | null => {
  const source = (block.source ?? {}) as Json
  if (source.type !== 'base64' || typeof source.data !== 'string') return null
  const mediaType = String(source.media_type)
  if (block.type === 'image') return { kind: 'image', mediaType, data: source.data }
  if (block.type === 'document' && mediaType === 'application/pdf') return { kind: 'pdf', mediaType, data: source.data }
  return null
}

// Splits blocks into the text a model reads and the attachments it can take; the rest become notes.
function partsOf(blocks: readonly Block[], media: Media): { text: string; attachments: Attachment[] } {
  const lines: string[] = []
  const attachments: Attachment[] = []
  for (const b of blocks) {
    if (b.type === 'text') {
      lines.push(String(b.text))
      continue
    }
    const attachment = attachmentOf(b)
    if (attachment && (attachment.kind === 'image' ? media.images : media.pdf)) {
      attachments.push(attachment)
      lines.push(`[${attachment.kind === 'image' ? 'image' : 'PDF'} ${attachments.length} attached below]`)
    } else {
      lines.push(`[${b.type} omitted: this model cannot read it]`)
    }
  }
  return { text: lines.join('\n'), attachments }
}

function toolResult(block: Block, media: Media): { text: string; attachments: Attachment[] } {
  const content = block.content
  const parts = typeof content === 'string' ? { text: content, attachments: [] } : partsOf(Array.isArray(content) ? (content as Block[]) : [], media)
  return { text: block.is_error === true ? `Error: ${parts.text}` : parts.text, attachments: parts.attachments }
}

const dataUrl = (a: Attachment): string => `data:${a.mediaType};base64,${a.data}`
const toolUsesOf = (blocks: readonly Block[]) => blocks.filter(b => b.type === 'tool_use')
const ATTACHED = 'Attachments from the tool results above:'

export function chatRequest(
  model: string,
  effort: string,
  system: string,
  messages: readonly ApiMessage[],
  tools: readonly ToolDef[],
  memory: ReasoningMemory,
  media: Media,
): Json {
  const out: Json[] = [{ role: 'system', content: system }]
  const userMessage = (text: string, attachments: readonly Attachment[]): Json => ({
    role: 'user',
    content:
      attachments.length === 0
        ? text
        : [{ type: 'text', text }, ...attachments.map(a => ({ type: 'image_url', image_url: { url: dataUrl(a) } }))],
  })
  for (const message of messages) {
    const blocks = blocksOf(message.content)
    if (message.role === 'user') {
      const fromTools: Attachment[] = []
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue
        const result = toolResult(b, media)
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, content: result.text })
        fromTools.push(...result.attachments)
      }
      if (fromTools.length > 0) out.push(userMessage(ATTACHED, fromTools))
      const own = partsOf(blocks.filter(b => b.type !== 'tool_result' && b.type !== 'tool_use'), media)
      if (own.text) out.push(userMessage(own.text, own.attachments))
      continue
    }
    const calls = toolUsesOf(blocks).map(b => ({
      id: b.id,
      type: 'function',
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }))
    const text = textOf(blocks)
    if (!text && calls.length === 0) continue
    const assistant: Json = { role: 'assistant', content: text }
    const first = calls[0]
    if (first) {
      assistant.tool_calls = calls
      const reasoning = memory.get(String(first.id))
      if (typeof reasoning === 'string') assistant.reasoning_content = reasoning
    }
    out.push(assistant)
  }
  return {
    model,
    reasoning_effort: effort,
    stream: true,
    stream_options: { include_usage: true },
    messages: out,
    tools: tools.map(t => ({ type: 'function', function: t })),
  }
}

export function responsesRequest(
  model: string,
  effort: string,
  system: string,
  messages: readonly ApiMessage[],
  tools: readonly ToolDef[],
  memory: ReasoningMemory,
  media: Media,
): Json {
  const input: unknown[] = []
  const userItem = (text: string, attachments: readonly Attachment[]): Json => ({
    role: 'user',
    content:
      attachments.length === 0
        ? text
        : [
            { type: 'input_text', text },
            ...attachments.map((a, i) =>
              a.kind === 'image'
                ? { type: 'input_image', image_url: dataUrl(a) }
                : { type: 'input_file', filename: `attachment-${i + 1}.pdf`, file_data: dataUrl(a) },
            ),
          ],
  })
  for (const message of messages) {
    const blocks = blocksOf(message.content)
    if (message.role === 'user') {
      const fromTools: Attachment[] = []
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue
        const result = toolResult(b, media)
        input.push({ type: 'function_call_output', call_id: b.tool_use_id, output: result.text })
        fromTools.push(...result.attachments)
      }
      if (fromTools.length > 0) input.push(userItem(ATTACHED, fromTools))
      const own = partsOf(blocks.filter(b => b.type !== 'tool_result' && b.type !== 'tool_use'), media)
      if (own.text) input.push(userItem(own.text, own.attachments))
      continue
    }
    const calls = toolUsesOf(blocks)
    const first = calls[0]
    const reasoning = first ? memory.get(String(first.id)) : undefined
    if (Array.isArray(reasoning)) input.push(...reasoning)
    const text = textOf(blocks)
    if (text) input.push({ role: 'assistant', content: text })
    for (const b of calls) {
      input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) })
    }
  }
  return {
    model,
    reasoning: { effort, summary: 'auto' },
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    instructions: system,
    input,
    tools: tools.map(t => ({ type: 'function', ...t })),
  }
}

export function requestFor(
  api: Api,
  model: string,
  effort: string,
  system: string,
  messages: readonly ApiMessage[],
  tools: readonly ToolDef[],
  memory: ReasoningMemory,
  media: Media,
): Json {
  return (api === 'chat' ? chatRequest : responsesRequest)(model, effort, system, messages, tools, memory, media)
}

// Server-sent events: feed raw text, get each complete event's parsed `data` JSON.
export class EventStream {
  private buffer = ''

  push(text: string): Json[] {
    this.buffer += text.replace(/\r\n/g, '\n')
    const events: Json[] = []
    let end: number
    while ((end = this.buffer.indexOf('\n\n')) !== -1) {
      const raw = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 2)
      const data = raw
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (data && data !== '[DONE]') events.push(JSON.parse(data) as Json)
    }
    return events
  }
}

const parseArguments = (json: string): unknown => {
  if (!json.trim()) return {}
  try {
    return JSON.parse(json)
  } catch {
    return {}
  }
}

export const errorText = (error: unknown): string => {
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const e = error as Json
    return String(e.message ?? JSON.stringify(e))
  }
  return 'unknown error'
}

const billingOf = (usage: Json): string | null => {
  const source = ((usage.opencode ?? {}) as Json).billing_source
  return typeof source === 'string' ? source : null
}

// Folds one provider's stream events into engine chunks and, at the end, the step's outcome.
export class StepFolder {
  private nextIndex = 0
  private readonly blocks = new Map<string, number>()
  private readonly tools = new Map<string, { index: number; id: string; name: string; args: string }>()
  private answer = ''
  private reasoningText = ''
  private finish: string | null = null
  private usage: StepUsage | null = null
  private billing: string | null = null
  private reasoningItems: unknown[] = []

  constructor(private readonly api: Api) {}

  // The response block a key's chunks go in, allocated in order of first appearance.
  block(key: string): number {
    let index = this.blocks.get(key)
    if (index === undefined) {
      index = this.nextIndex++
      this.blocks.set(key, index)
    }
    return index
  }

  fold(event: Json): Chunk[] {
    if (event.error) throw new Error(errorText(event.error))
    return this.api === 'chat' ? this.foldChat(event) : this.foldResponses(event)
  }

  private foldChat(event: Json): Chunk[] {
    const chunks: Chunk[] = []
    if (event.usage) {
      const u = event.usage as Json
      const cached = Number((u.prompt_tokens_details as Json | undefined)?.cached_tokens ?? 0)
      this.usage = {
        input_tokens: Number(u.prompt_tokens ?? 0) - cached,
        output_tokens: Number(u.completion_tokens ?? 0),
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: 0,
      }
      this.billing = billingOf(u)
    }
    const choice = (event.choices as Json[] | undefined)?.[0]
    if (!choice) return chunks
    const delta = (choice.delta ?? {}) as Json
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      this.reasoningText += delta.reasoning_content
      chunks.push({ kind: 'thinking', index: this.block('reasoning'), text: delta.reasoning_content })
    }
    if (typeof delta.content === 'string' && delta.content) {
      this.answer += delta.content
      chunks.push({ kind: 'text', index: this.block('text'), text: delta.content })
    }
    for (const call of (delta.tool_calls as Json[] | undefined) ?? []) {
      const key = `tool:${String(call.index ?? 0)}`
      const fn = (call.function ?? {}) as Json
      let tool = this.tools.get(key)
      if (!tool) {
        tool = { index: this.block(key), id: String(call.id), name: String(fn.name), args: '' }
        this.tools.set(key, tool)
        chunks.push({ kind: 'tool', index: tool.index, id: tool.id, name: tool.name })
      }
      if (typeof fn.arguments === 'string' && fn.arguments) {
        tool.args += fn.arguments
        chunks.push({ kind: 'input', index: tool.index, json: fn.arguments })
      }
    }
    if (typeof choice.finish_reason === 'string') this.finish = choice.finish_reason
    return chunks
  }

  private foldResponses(event: Json): Chunk[] {
    const at = `out:${String(event.output_index ?? 0)}`
    switch (event.type) {
      case 'response.output_item.added': {
        const item = (event.item ?? {}) as Json
        if (item.type !== 'function_call') return []
        const tool = { index: this.block(at), id: String(item.call_id), name: String(item.name), args: '' }
        this.tools.set(at, tool)
        return [{ kind: 'tool', index: tool.index, id: tool.id, name: tool.name }]
      }
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        return [{ kind: 'thinking', index: this.block(at), text: String(event.delta) }]
      case 'response.output_text.delta':
        this.answer += String(event.delta)
        return [{ kind: 'text', index: this.block(at), text: String(event.delta) }]
      case 'response.function_call_arguments.delta': {
        const tool = this.tools.get(at)
        if (!tool) return []
        tool.args += String(event.delta)
        return [{ kind: 'input', index: tool.index, json: String(event.delta) }]
      }
      case 'response.completed':
      case 'response.incomplete': {
        const response = (event.response ?? {}) as Json
        const u = (response.usage ?? {}) as Json
        const cached = Number((u.input_tokens_details as Json | undefined)?.cached_tokens ?? 0)
        this.usage = {
          input_tokens: Number(u.input_tokens ?? 0) - cached,
          output_tokens: Number(u.output_tokens ?? 0),
          cache_read_input_tokens: cached,
          cache_creation_input_tokens: 0,
        }
        this.billing = billingOf(u)
        this.reasoningItems = ((response.output as Json[] | undefined) ?? []).filter(o => o.type === 'reasoning')
        this.finish = event.type === 'response.completed' ? 'stop' : 'length'
        return []
      }
      case 'response.failed':
        throw new Error(errorText(((event.response ?? {}) as Json).error ?? 'the response failed'))
      default:
        return []
    }
  }

  outcome(): StepOutcome {
    if (this.finish === null) throw new Error('the response stream ended before the model finished')
    return this.settle(this.finish)
  }

  // A response cut short: what arrived is kept, and the tool calls it began still run (a call whose
  // arguments were cut fails as a malformed call would, and the model sees that and retries).
  cut(): StepOutcome {
    return this.settle(this.finish ?? 'stop')
  }

  private settle(finish: string): StepOutcome {
    const toolUses = [...this.tools.values()].map(t => ({ id: t.id, name: t.name, input: parseArguments(t.args) }))
    const stopReason = toolUses.length > 0 ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn'
    const reasoning = this.api === 'chat' ? this.reasoningText || undefined : this.reasoningItems.length > 0 ? this.reasoningItems : undefined
    return { answer: this.answer, toolUses, stopReason, usage: this.usage, reasoning, billing: this.billing }
  }
}
