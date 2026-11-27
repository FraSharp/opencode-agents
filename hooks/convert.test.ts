import { expect, test } from 'claude-code/testing'
import { chatRequest, EventStream, responsesRequest, StepFolder, type ApiMessage, type ReasoningMemory } from './convert.js'

const PNG = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }
const PDF = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' } }

const conversation: ApiMessage[] = [
  { role: 'user', content: 'Read /tmp/a.txt' },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Reading it.' },
      { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/tmp/a.txt' } },
    ],
  },
  {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'hello' }] },
      { type: 'text', text: 'now summarise' },
    ],
  },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'dropped' }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_2', content: 'boom', is_error: true }] },
]
const tools = [{ name: 'Read', description: 'Reads a file', parameters: { type: 'object' } }]
const TEXT_ONLY = { images: false, pdf: false }

test('chat request carries tool calls, results, errors and replayed reasoning', () => {
  const memory: ReasoningMemory = new Map([['call_1', 'I should read the file']])
  const body = chatRequest('deepseek-v4.1-flash', 'max', 'SYSTEM', conversation, tools, memory, TEXT_ONLY)
  expect(body.reasoning_effort).toBe('max')
  expect(body.messages).toEqual([
    { role: 'system', content: 'SYSTEM' },
    { role: 'user', content: 'Read /tmp/a.txt' },
    {
      role: 'assistant',
      content: 'Reading it.',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"/tmp/a.txt"}' } }],
      reasoning_content: 'I should read the file',
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'hello' },
    { role: 'user', content: 'now summarise' },
    { role: 'tool', tool_call_id: 'call_2', content: 'Error: boom' },
  ])
  expect(body.tools).toEqual([{ type: 'function', function: tools[0] }])
})

test('chat request attaches tool-result images after the tool messages and notes what the model cannot read', () => {
  const messages: ApiMessage[] = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: [PNG, PDF] }] }]
  const body = chatRequest('m', 'max', 'S', messages, [], new Map(), { images: true, pdf: false })
  expect(body.messages).toEqual([
    { role: 'system', content: 'S' },
    { role: 'tool', tool_call_id: 'call_1', content: '[image 1 attached below]\n[document omitted: this model cannot read it]' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Attachments from the tool results above:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBOR' } },
      ],
    },
  ])
  const blind = chatRequest('m', 'max', 'S', messages, [], new Map(), TEXT_ONLY)
  expect(blind.messages).toEqual([
    { role: 'system', content: 'S' },
    { role: 'tool', tool_call_id: 'call_1', content: '[image omitted: this model cannot read it]\n[document omitted: this model cannot read it]' },
  ])
})

test('responses request replays reasoning items ahead of the call they led to', () => {
  const item = { type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque' }
  const body = responsesRequest('muse-spark-1.3-contributor', 'xhigh', 'SYSTEM', conversation, tools, new Map([['call_1', [item]]]), TEXT_ONLY)
  expect(body.instructions).toBe('SYSTEM')
  expect(body.reasoning).toEqual({ effort: 'xhigh', summary: 'auto' })
  expect(body.input).toEqual([
    { role: 'user', content: 'Read /tmp/a.txt' },
    item,
    { role: 'assistant', content: 'Reading it.' },
    { type: 'function_call', call_id: 'call_1', name: 'Read', arguments: '{"file_path":"/tmp/a.txt"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'hello' },
    { role: 'user', content: 'now summarise' },
    { type: 'function_call_output', call_id: 'call_2', output: 'Error: boom' },
  ])
})

test('responses request attaches images and PDFs the model reads', () => {
  const messages: ApiMessage[] = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: [PNG, PDF] }] }]
  const body = responsesRequest('m', 'x', 'S', messages, [], new Map(), { images: true, pdf: true })
  expect(body.input).toEqual([
    { type: 'function_call_output', call_id: 'c', output: '[image 1 attached below]\n[PDF 2 attached below]' },
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'Attachments from the tool results above:' },
        { type: 'input_image', image_url: 'data:image/png;base64,iVBOR' },
        { type: 'input_file', filename: 'attachment-2.pdf', file_data: 'data:application/pdf;base64,JVBER' },
      ],
    },
  ])
})

test('event stream joins events split across reads and skips [DONE]', () => {
  const events = new EventStream()
  expect(events.push('data: {"a":')).toEqual([])
  expect(events.push('1}\r\n\r\nevent: x\ndata: {"b":2}\n\ndata: [DONE]\n\n')).toEqual([{ a: 1 }, { b: 2 }])
})

test('chat stream folds into thinking, text, a tool call, usage and billing', () => {
  const folder = new StepFolder('chat')
  const chunks = [
    { choices: [{ delta: { reasoning_content: 'think' } }] },
    { choices: [{ delta: { content: 'Reading.' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_9', function: { name: 'Read' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"file_path":"/x"}' } }] }, finish_reason: 'tool_calls' }] },
    {
      choices: [],
      usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 60 }, opencode: { billing_source: 'go' } },
    },
  ].flatMap(e => folder.fold(e))
  expect(chunks).toEqual([
    { kind: 'thinking', index: 0, text: 'think' },
    { kind: 'text', index: 1, text: 'Reading.' },
    { kind: 'tool', index: 2, id: 'call_9', name: 'Read' },
    { kind: 'input', index: 2, json: '{"file_path":"/x"}' },
  ])
  expect(folder.outcome()).toEqual({
    answer: 'Reading.',
    toolUses: [{ id: 'call_9', name: 'Read', input: { file_path: '/x' } }],
    stopReason: 'tool_use',
    usage: { input_tokens: 40, output_tokens: 20, cache_read_input_tokens: 60, cache_creation_input_tokens: 0 },
    reasoning: 'think',
    billing: 'go',
  })
})

test('responses stream folds into chunks and keeps reasoning items', () => {
  const folder = new StepFolder('responses')
  const reasoning = { type: 'reasoning', id: 'rs', encrypted_content: 'e' }
  const chunks = [
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'plan' },
    { type: 'response.output_text.delta', output_index: 1, delta: 'Done.' },
    { type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 'call_m', name: 'Bash' } },
    { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"command":"ls"}' },
    {
      type: 'response.completed',
      response: {
        output: [reasoning, { type: 'message' }],
        usage: { input_tokens: 50, output_tokens: 5, input_tokens_details: { cached_tokens: 10 }, opencode: { billing_source: 'balance' } },
      },
    },
  ].flatMap(e => folder.fold(e))
  expect(chunks).toEqual([
    { kind: 'thinking', index: 0, text: 'plan' },
    { kind: 'text', index: 1, text: 'Done.' },
    { kind: 'tool', index: 2, id: 'call_m', name: 'Bash' },
    { kind: 'input', index: 2, json: '{"command":"ls"}' },
  ])
  expect(folder.outcome()).toEqual({
    answer: 'Done.',
    toolUses: [{ id: 'call_m', name: 'Bash', input: { command: 'ls' } }],
    stopReason: 'tool_use',
    usage: { input_tokens: 40, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
    reasoning: [reasoning],
    billing: 'balance',
  })
})

test('an answer cut at the token limit stops as max_tokens', () => {
  const folder = new StepFolder('chat')
  folder.fold({ choices: [{ delta: { content: 'partial' }, finish_reason: 'length' }] })
  expect(folder.outcome().stopReason).toBe('max_tokens')
})

test('a response cut short keeps what arrived and still runs the tool calls it began', () => {
  const folder = new StepFolder('chat')
  folder.fold({ choices: [{ delta: { content: 'Running it.' } }] })
  folder.fold({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Bash', arguments: '{"comm' } }] } }] })
  expect(() => folder.outcome()).toThrow('ended before the model finished')
  const cut = folder.cut()
  expect(cut.answer).toBe('Running it.')
  expect(cut.stopReason).toBe('tool_use')
  expect(cut.toolUses).toEqual([{ id: 'c1', name: 'Bash', input: {} }])
  expect(folder.block('note')).toBe(2)
})

test('errors in the stream are failures', () => {
  expect(() => new StepFolder('chat').fold({ error: { message: 'rate limited' } })).toThrow('rate limited')
  expect(() => new StepFolder('responses').fold({ type: 'response.failed', response: { error: { message: 'bad input' } } })).toThrow('bad input')
})
