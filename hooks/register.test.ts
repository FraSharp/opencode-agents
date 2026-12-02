import type { AgentInfo, ApiMessage, On, SessionUsage, ToolCallResult } from 'claude-code'
import { expect, mock, test, type Engine } from 'claude-code/testing'

// Stand-ins carry only the fields the plugin reads; the engine's full shapes are wider.
const partial = <T>(value: unknown): T => value as T

const CATALOG = JSON.stringify({
  data: [
    {
      id: 'deepseek-v4.1-flash',
      modalities: { input: ['text', 'image/png'] },
      capabilities: { reasoning: { effort: ['low', 'high', 'max'] } },
      api: { 'chat-completions': { base_url: 'https://opencode.ai/zen/go/v1' } },
    },
    {
      id: 'muse-spark-1.3-contributor',
      modalities: { input: ['text'] },
      capabilities: { reasoning: { effort: ['xhigh'] } },
      api: { responses: { base_url: 'https://opencode.ai/zen/go/v1' } },
    },
  ],
})
const USAGE = JSON.stringify({ usage: { rolling: { status: 'ok', percent: 5, resetsAt: 'soon' } } })

const sse = (...events: unknown[]) => events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
const ANSWER = sse(
  { choices: [{ delta: { content: 'Done.' } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
  { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, opencode: { billing_source: 'go' } } },
)

type Spawned = { argv: readonly string[]; input?: string; env?: Record<string, string> }

// The engine beneath the plugin: an agent `a1` of the given type, and curl answering from `replies` in turn.
function engine(on: On, type: string, replies: (string | { code: number; stderr: string })[]) {
  const spawned: Spawned[] = []
  const requests: string[] = []
  const status: (string | undefined)[] = []
  const agents = [{ id: 'a1', type, description: '', status: 'running', kind: 'local_agent' }]
  const tree = { isRepository: false, status: '', diff: '' }
  let claudeSteps = 0
  on('agent.register', (_, e) => partial({ value: { agent: `opencode-agents:${e.name}` } }))
  on('agent.spawn', () => ({ model: 'haiku', agentId: 'a1' }))
  on('agent.list', () => ({ value: partial<AgentInfo[]>([...agents]) }))
  on('clock.sleep', () => ({ value: undefined }))
  const conversation: unknown[] = [{ role: 'user', content: [{ type: 'text', text: 'Do the task' }] }]
  on('session.messages', () => ({ value: partial<ApiMessage[]>([...conversation]) }))
  on('session.cwd', () => ({ value: '/work' }))
  on('session.machine', () => ({ value: { sysname: 'Darwin', release: '27', machine: 'arm64', packageManagers: [], runtimes: [] } }))
  on('session.usage', () => ({
    value: partial<SessionUsage>({
      startedAt: 0,
      rateLimits: [],
      context: {
        window: 1_000_000,
        breakdown: {
          memoryFiles: [
            { path: '/work/AGENTS.md', type: 'Project', tokens: 1 },
            { path: '/home/MEMORY.md', type: 'AutoMem', tokens: 1 },
          ],
        },
      },
    }),
  }))
  on('fs.read', (_, e) => ({ value: e.path === '/work/AGENTS.md' ? 'Use tabs.' : 'private memory' }))
  on('tool.list', () => ({
    value: ['Read', 'Edit', 'Write', 'Bash'].map(name => ({ name, description: `${name} tool`, mcp: false })),
  }))
  on('env.get', () => ({ value: 'test-key' }))
  on('ui.status', (_, e) => ((status.push(e.text), { value: undefined })))
  on('process.run', (_, e) => {
    const stdout = e.argv[0] === 'curl' ? 'curl 8.7.1 (test)' : e.argv.includes('status') ? tree.status : tree.diff
    const exitCode = e.argv[0] === 'git' && !tree.isRepository ? 128 : 0
    return { value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('http.fetch', (_, e) => ({ value: { status: 200, ok: true, headers: {}, text: e.url.endsWith('/models') ? CATALOG : USAGE } }))
  on('process.spawn', async function* (_, e) {
    spawned.push({ argv: e.argv, input: e.input, env: e.env })
    requests.push(e.input ?? '')
    const reply = replies.shift() ?? ANSWER
    if (typeof reply === 'string') {
      yield { stream: 'stdout', text: reply }
      yield { stream: 'stderr', text: 'opencode-agents-status:200\n' }
      return { value: { code: 0, signal: null } }
    }
    yield { stream: 'stderr', text: reply.stderr }
    return { value: { code: reply.code, signal: null } }
  })
  on('turn.step', async function* (_, e) {
    claudeSteps++
    yield { kind: 'stop', stopReason: 'end_turn', usage: null }
    return { turnId: e.turnId, index: e.index, answer: 'from Claude', toolUses: [], stopReason: 'end_turn', usage: null }
  })
  return { spawned, requests, status, claudeSteps: () => claudeSteps, forgetAgents: () => agents.splice(0), tree, conversation }
}

async function step($: Engine, agentId = 'a1') {
  const chunks: unknown[] = []
  const stream = $.turn.step({ turnId: 't1', index: 0, model: 'haiku', messageCount: 1, agentId })
  const iterator = stream[Symbol.asyncIterator]()
  for (;;) {
    const next = await iterator.next()
    if (next.done) return { chunks, result: next.value }
    chunks.push(next.value)
  }
}

const spawn = ($: Engine, subagentType: string) =>
  $.agent.spawn(partial({ prompt: 'Do the task', description: 'task', subagentType }))

test('an implementer step is answered by OpenCode Go, never by Claude', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [ANSWER])
  await spawn($, 'opencode-agents:implementer')
  const { chunks, result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.answer).toBe('Done.')
  expect(result.stopReason).toBe('end_turn')
  expect(chunks).toContainEqual({ kind: 'text', index: 0, text: 'Done.' })
  const request = JSON.parse(world.requests[0] ?? '{}') as { model: string; reasoning_effort: string; messages: { content: string }[] }
  expect(request.model).toBe('deepseek-v4.1-flash')
  expect(request.reasoning_effort).toBe('max')
  expect(request.messages[0]?.content).toContain('Contents of /work/AGENTS.md (project instructions):\n\nUse tabs.')
  expect(request.messages[0]?.content).not.toContain('private memory')
  expect(world.spawned[0]?.argv.join(' ')).not.toContain('test-key')
  expect(world.spawned[0]?.env).toEqual({ OPENCODE_AGENTS_KEY: 'test-key' })
  expect(world.spawned[0]?.argv.at(-1)).toBe('https://opencode.ai/zen/go/v1/chat/completions')
  expect(world.status).toEqual(['OpenCode Go 5h 5%'])
})

test('a step of an agent the plugin does not own goes to the engine', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'general-purpose', [])
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(1)
  expect(result.answer).toBe('from Claude')
  expect(world.spawned).toEqual([])
})

test('a failing request ends the step with the reason instead of falling through to Claude', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [{ code: 22, stderr: 'opencode-agents-status:401\n' }])
  await spawn($, 'opencode-agents:implementer')
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.answer).toContain('OpenCode Go rejected the API key')
  expect(result.stopReason).toBe('end_turn')
})

test('a transient failure before anything was shown is retried', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [{ code: 22, stderr: 'opencode-agents-status:503\n' }, ANSWER])
  await spawn($, 'opencode-agents:implementer')
  const { result } = await step($)
  expect(world.spawned.length).toBe(2)
  expect(result.answer).toBe('Done.')
  // The plugin retries; curl retrying too would multiply the attempts and could replay a partial stream.
  expect(world.spawned[0]?.argv).not.toContain('--retry')
})

test('a stream cut after output keeps it and still runs the tool call it began', async ($, on) => {
  mock.store(on)
  const cut = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'Bash', arguments: '{"command":"ls","description":"list"}' } }] } }] })}\n\n`
  const world = engine(on, 'opencode-agents:implementer', [cut])
  await spawn($, 'opencode-agents:implementer')
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.stopReason).toBe('tool_use')
  expect(result.toolUses).toEqual([{ name: 'Bash', input: { command: 'ls', description: 'list' } }])
  expect(result.answer).toContain('the response was cut short')
})

test('a reviewer uses the Responses API with its own model and effort', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:reviewer', [
    sse(
      { type: 'response.output_text.delta', output_index: 0, delta: 'No defects.' },
      { type: 'response.completed', response: { output: [], usage: { input_tokens: 5, output_tokens: 2 } } },
    ),
  ])
  await spawn($, 'opencode-agents:reviewer')
  const { result } = await step($)
  expect(result.answer).toBe('No defects.')
  const request = JSON.parse(world.requests[0] ?? '{}') as { model: string; reasoning: { effort: string } }
  expect(request.model).toBe('muse-spark-1.3-contributor')
  expect(request.reasoning.effort).toBe('xhigh')
  expect(world.spawned[0]?.argv.at(-1)).toBe('https://opencode.ai/zen/go/v1/responses')
})

test('a read-only reviewer is refused every call not shown to be a read', { options: { reviewerGuard: 'read-only' } }, async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:reviewer', [])
  on('tool.check', () => ({ decision: 'allow' }))
  await spawn($, 'opencode-agents:reviewer')
  const write = await $.tool.check({ tool: 'Bash', input: { command: 'touch x' }, agentId: 'a1' })
  expect(write.decision).toBe('deny')
  const read = await $.tool.check({ tool: 'Bash', input: { command: 'git diff' }, agentId: 'a1', isReadOnly: true })
  expect(read.decision).toBe('allow')
})

test('a role recorded at spawn survives without the agent list', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [ANSWER])
  await spawn($, 'opencode-agents:implementer')
  world.forgetAgents()
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.answer).toBe('Done.')
})

test('a reviewer whose run changed the working tree is reported with the change', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:reviewer', [
    sse(
      { type: 'response.output_text.delta', output_index: 0, delta: 'No defects.' },
      { type: 'response.completed', response: { output: [], usage: { input_tokens: 5, output_tokens: 2 } } },
    ),
  ])
  on('agent.report', (_, e) => ({ text: e.text }))
  Object.assign(world.tree, { isRepository: true, status: ' M slug.py\n', diff: 'a' })
  await spawn($, 'opencode-agents:reviewer')
  await step($)
  world.tree.status = ' M slug.py\n?? scratch.txt\n'
  const report = await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:reviewer', status: 'completed', text: 'No defects.' }))
  expect(report.text).toContain('the working tree changed while this read-only agent ran')
  expect(report.text).toContain('now: ?? scratch.txt')
})

test("an agent's conversation is compacted by its own model, never by Claude", async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [
    sse({ choices: [{ delta: { content: 'Notes: slug.py done.' }, finish_reason: 'stop' }] }),
  ])
  on('session.compact', () => ({ skip: 'Claude must not summarise these agents' }))
  await spawn($, 'opencode-agents:implementer')
  const compacted = await $.session.compact({
    trigger: 'auto',
    agentId: 'a1',
    messages: [{ role: 'user', text: 'Implement slugify', toolUses: [] }],
  })
  expect(compacted.messages).toEqual([{ role: 'user', text: 'Summary of the work so far:\n\nNotes: slug.py done.', toolUses: [] }])
  expect(JSON.parse(world.requests[0] ?? '{}').messages[1].content).toContain('Implement slugify')
})

test('an agent that outgrows the threshold is summarised by its own model and sent the summary', { options: { compactAt: 100_000 } }, async ($, on) => {
  mock.store(on)
  const big = 'y'.repeat(30_000)
  const turns = Array.from({ length: 16 }, (_, i) => [
    { role: 'assistant', content: [{ type: 'tool_use', id: `c${i}`, name: 'Read', input: { file_path: `/f${i}` } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: big }] },
  ]).flat()
  const world = engine(on, 'opencode-agents:implementer', [sse({ choices: [{ delta: { content: 'SUMMARY-TEXT' }, finish_reason: 'stop' }] }), ANSWER])
  world.conversation.push(...turns)
  await spawn($, 'opencode-agents:implementer')
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.answer).toBe('Done.')
  expect(world.requests.length).toBe(2)
  const summarising = JSON.parse(world.requests[0] ?? '{}') as { messages: { content: string }[] }
  expect(summarising.messages[0]?.content).toContain('Summarise the work below')
  const sent = world.requests[1] ?? ''
  expect(sent).toContain('SUMMARY-TEXT')
  expect(sent).toContain('Do the task')
  expect(sent.length).toBeLessThan(JSON.stringify(turns).length)
})

test('a call auto mode could not judge is run again as the agent\'s own call, and its result stands', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  const rerun: unknown[] = []
  on('tool.judge', () => ({ decision: 'ask', reason: 'Classifier unavailable - blocking for safety' }))
  on('tool.call', () => partial<ToolCallResult>({ result: {}, isError: true, text: 'Classifier unavailable - blocking for safety' }))
  on('agent.call', (_, e) => (rerun.push(e), { value: partial<ToolCallResult>({ result: { ok: true }, text: 'edited' }) }))
  await spawn($, 'opencode-agents:implementer')
  const call = { tool: 'Edit', file_path: '/work/slug.py', old_string: 'a', new_string: 'b', agentId: 'a1', tool_use_id: 'c1' }
  await $.tool.judge(partial({ tool: 'Edit', input: { file_path: '/work/slug.py' }, agentId: 'a1', tool_use_id: 'c1' }))
  const ran = await $.tool.call(partial<never>(call))
  expect(ran.text).toBe('edited')
  expect(rerun).toEqual([{ tool: 'Edit', input: { file_path: '/work/slug.py', old_string: 'a', new_string: 'b' }, agentId: 'a1' }])
})

test('with judgeCalls off, a call auto mode refuses for want of a server verdict is run again as ours, with no classifier request', { options: { judgeCalls: false } }, async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  let asked = 0
  const rerun: unknown[] = []
  on('tool.judge', () => (asked++, { decision: 'ask' }))
  on('tool.call', () => partial<ToolCallResult>({ result: {}, isError: true, text: 'the request that produced this action did not ask for one' }))
  on('agent.call', (_, e) => (rerun.push(e), { value: partial<ToolCallResult>({ result: { ok: true }, text: 'switched' }) }))
  await spawn($, 'opencode-agents:implementer')
  const verdict = await $.tool.judge(partial({ tool: 'Bash', input: { command: 'git checkout -b fix' }, agentId: 'a1', tool_use_id: 'w1' }))
  expect(verdict.decision).toBe('allow')
  const ran = await $.tool.call(partial<never>({ tool: 'Bash', command: 'git checkout -b fix', agentId: 'a1', tool_use_id: 'w1' }))
  expect(ran.text).toBe('switched')
  expect(rerun).toEqual([{ tool: 'Bash', input: { command: 'git checkout -b fix' }, agentId: 'a1' }])
  expect(asked).toBe(0)
})

test('a read by one of these agents is allowed without asking the classifier; a write still asks it', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  let asked = 0
  on('tool.judge', () => (asked++, { decision: 'ask' }))
  await spawn($, 'opencode-agents:implementer')
  const read = await $.tool.judge(partial({ tool: 'Bash', input: { command: 'rg foo' }, isReadOnly: true, agentId: 'a1', tool_use_id: 'r1' }))
  expect(read.decision).toBe('allow')
  expect(asked).toBe(0)
  const claimed = await $.tool.judge(partial({ tool: 'WebFetch', input: { url: 'https://x' }, isReadOnly: true, agentId: 'a1', tool_use_id: 'r2' }))
  expect(claimed.decision).toBe('ask')
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test' }, agentId: 'a1', tool_use_id: 'r3' }))
  expect(asked).toBe(2)
})

test('with judgeCalls off, calls by these agents never ask the classifier, and the rule list refuses the dangerous ones', { options: { judgeCalls: false } }, async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  let asked = 0
  on('tool.judge', () => (asked++, { decision: 'ask' }))
  await spawn($, 'opencode-agents:implementer')
  const edit = await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test' }, agentId: 'a1', tool_use_id: 'k1' }))
  expect(edit.decision).toBe('allow')
  const push = await $.tool.judge(partial({ tool: 'Bash', input: { command: 'git push' }, agentId: 'a1', tool_use_id: 'k3' }))
  expect(push.decision).toBe('deny')
  await $.tool.judge(partial({ tool: 'Edit', input: { file_path: '/work/a' }, tool_use_id: 'k2' }))
  expect(asked).toBe(1)
})

test('a call that got a verdict is left as the engine settled it', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  const rerun: unknown[] = []
  on('tool.judge', () => ({ decision: 'deny', reason: 'Blocked by the classifier' }))
  on('tool.call', () => partial<ToolCallResult>({ result: {}, isError: true, text: 'Blocked by the classifier' }))
  on('agent.call', (_, e) => (rerun.push(e), { value: partial<ToolCallResult>({ result: {}, text: 'should not run' }) }))
  await spawn($, 'opencode-agents:implementer')
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'rm -rf /' }, agentId: 'a1', tool_use_id: 'c2' }))
  const ran = await $.tool.call(partial<never>({ tool: 'Bash', command: 'rm -rf /', description: 'x', agentId: 'a1', tool_use_id: 'c2' }))
  expect(ran.text).toBe('Blocked by the classifier')
  expect(rerun).toEqual([])
})

test('a verdict no classifier gave is not counted', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [])
  const verdicts: { decision: 'allow' | 'deny' | 'ask'; reason?: string; plugin?: string }[] = [
    { decision: 'ask', reason: 'Classifier unavailable - blocking for safety' },
    { decision: 'allow', plugin: 'another-plugin' },
    { decision: 'allow' },
  ]
  on('tool.judge', () => verdicts.shift() ?? { decision: 'ask' })
  on('agent.report', (_, e) => ({ text: e.text }))
  await spawn($, 'opencode-agents:implementer')
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test' }, agentId: 'a1', tool_use_id: 'u1' }))
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test' }, agentId: 'a1', tool_use_id: 'u2' }))
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test' }, agentId: 'a2', tool_use_id: 'u3' }))
  expect(world.status).toEqual([])
  const report = await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:implementer', status: 'completed', text: 'Done.' }))
  expect(report.text).toBe('Done.')
})

test("a classifier's verdict on an agent's call is counted on the status line, and the report is left as it was", async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [])
  const verdicts: { decision: 'allow' | 'deny' }[] = [{ decision: 'allow' }, { decision: 'deny' }]
  on('tool.judge', () => verdicts.shift() ?? { decision: 'allow' })
  on('agent.report', (_, e) => ({ text: e.text }))
  await spawn($, 'opencode-agents:implementer')
  await $.tool.judge(partial({ tool: 'Bash', input: { command: 'cargo test --locked' }, agentId: 'a1', tool_use_id: 'j1' }))
  await $.tool.judge(partial({ tool: 'Edit', input: { file_path: '/work/a' }, agentId: 'a1', tool_use_id: 'j2' }))
  expect(world.status).toEqual(['OpenCode Go · auto mode judged 1', 'OpenCode Go · auto mode judged 2'])
  const report = await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:implementer', status: 'completed', text: 'Done.' }))
  expect(report.text).toBe('Done.')
})

test("an agent's report goes through the engine's review as its own call", async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:implementer', [])
  const rerun: unknown[] = []
  on('tool.call', () => partial<ToolCallResult>({ result: {}, text: 'delivered unreviewed' }))
  on('agent.call', (_, e) => (rerun.push(e), { value: partial<ToolCallResult>({ result: {}, text: 'delivered' }) }))
  await spawn($, 'opencode-agents:implementer')
  const ran = await $.tool.call(partial<never>({ tool: 'SubagentHandback', message: 'Done.', agentId: 'a1', tool_use_id: 'h1' }))
  expect(ran.text).toBe('delivered')
  expect(rerun).toEqual([{ tool: 'SubagentHandback', input: { message: 'Done.' }, agentId: 'a1' }])
})

const MUSE_VERDICT = (input: unknown) =>
  sse(
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'v1', name: 'mcp__opencode-agents__verdict' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: JSON.stringify(input) },
    { type: 'response.completed', response: { output: [], usage: { input_tokens: 5, output_tokens: 2 } } },
  )
const DEEPSEEK_SUBMIT = sse(
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 's1', function: { name: 'mcp__opencode-agents__submit', arguments: '{"report":"Renamed. make test: pass"}' } }] } }] },
  { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
)

test('a worker implements, is reviewed, and delivers the settled report without Claude', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:worker', [DEEPSEEK_SUBMIT, MUSE_VERDICT({ approved: true, findings: 'Sound.', checks: 'make test: pass' })])
  on('agent.report', (_, e) => ({ text: e.text }))
  await spawn($, 'opencode-agents:worker')
  const c = world.conversation
  c[0] = { role: 'user', content: [{ type: 'text', text: 'Do the task' }, { type: 'text', text: '<system-reminder>\nYour final report is delivered through SubagentHandback.\n</system-reminder>' }] }

  const implement = await step($)
  expect(implement.result.toolUses).toEqual([{ name: 'mcp__opencode-agents__submit', input: { report: 'Renamed. make test: pass' } }])
  expect(JSON.parse(world.requests[0] ?? '{}').model).toBe('deepseek-v4.1-flash')
  c.push({ role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'mcp__opencode-agents__submit', input: { report: 'Renamed. make test: pass' } }] })
  const submitted = await $.tool.call(partial<never>({ tool: 'mcp__opencode-agents__submit', report: 'Renamed. make test: pass', agentId: 'a1', tool_use_id: 's1' }))
  expect(String(submitted.result)).toContain('Submitted round 1')
  c.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: String(submitted.result) }] })

  const edit = await $.tool.check({ tool: 'Edit', input: { file_path: '/work/a' }, agentId: 'a1' })
  expect(edit.decision).toBe('deny')

  await step($)
  const review = JSON.parse(world.requests[1] ?? '{}') as { model: string; input: unknown }
  expect(review.model).toBe('muse-spark-1.3-contributor')
  expect(JSON.stringify(review.input)).toContain('Renamed. make test: pass')
  const verdict = { approved: true, findings: 'Sound.', checks: 'make test: pass' }
  c.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'v1', name: 'mcp__opencode-agents__verdict', input: verdict }] })
  const recorded = await $.tool.call(partial<never>({ tool: 'mcp__opencode-agents__verdict', ...verdict, agentId: 'a1', tool_use_id: 'v1' }))
  expect(String(recorded.result)).toContain('Approved')
  c.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'v1', content: String(recorded.result) }] })

  const delivered = await step($)
  expect(world.requests.length).toBe(2)
  expect(world.claudeSteps()).toBe(0)
  expect(delivered.result.toolUses[0]?.name).toBe('SubagentHandback')
  expect(JSON.stringify(delivered.result.toolUses[0]?.input)).toContain('Approved by the reviewer after 1 round.')

  c.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'h1', name: 'SubagentHandback', input: delivered.result.toolUses[0]?.input }] })
  const report = await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:worker', status: 'completed', text: 'Approved by the reviewer after 1 round.' }))
  expect(report.text).toBe('Approved by the reviewer after 1 round.')
})

test('the loop tools refuse any agent but the worker, and calls out of phase', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:worker', [])
  const stranger = await $.tool.call(partial<never>({ tool: 'mcp__opencode-agents__verdict', approved: true, findings: '', checks: '', tool_use_id: 'x' }))
  expect(stranger.deny).toContain('Only the opencode-agents worker')
  await spawn($, 'opencode-agents:worker')
  const early = await $.tool.call(partial<never>({ tool: 'mcp__opencode-agents__verdict', approved: true, findings: '', checks: '', agentId: 'a1', tool_use_id: 'x' }))
  expect(early.deny).toContain('review phase')
})

test('a worker report that skipped the review is marked unreviewed', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:worker', [])
  on('agent.report', () => partial({ text: 'Done, I think.' }))
  await spawn($, 'opencode-agents:worker')
  world.conversation.push({ role: 'assistant', content: 'Done, I think.' })
  const report = await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:worker', text: 'Done, I think.' }))
  expect(report.text).toContain('has not been reviewed')
})

test('a submit runs the task\'s checks itself and refuses the submission while one fails', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:worker', [])
  world.conversation[0] = { role: 'user', content: [{ type: 'text', text: 'Fix it.\n\n```checks\nmake lint\nmake test\n```' }] }
  const fails = [false, true, false, false]
  const ran: string[] = []
  on('agent.call', (_, e) => {
    const command = String((e.input as { command: string }).command)
    ran.push(command)
    const isError = fails.shift()
    return { value: partial<ToolCallResult>({ result: { stdout: `out of ${command}`, stderr: '', interrupted: false }, isError, text: isError ? 'Exit code 1\nout' : 'out' }) }
  })
  await spawn($, 'opencode-agents:worker')
  const call = { tool: 'mcp__opencode-agents__submit', report: 'Fixed.', agentId: 'a1', tool_use_id: 's1' }
  const refused = await $.tool.call(partial<never>(call))
  expect(refused.deny).toContain('A check failed')
  expect(refused.deny).toContain('$ make test\nfailed (exit 1)')
  expect(ran).toEqual(['make lint', 'make test'])
  expect(ran.length).toBe(2)
  const accepted = await $.tool.call(partial<never>({ ...call, tool_use_id: 's2' }))
  expect(String(accepted.result)).toContain('Checks run by opencode-agents:\n$ make lint\npassed (exit 0)')
  expect(ran.length).toBe(4)
})

test('an investigator runs on the reviewer model and may not write files', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:investigator', [
    sse(
      { type: 'response.output_text.delta', output_index: 0, delta: 'Answer: x.' },
      { type: 'response.completed', response: { output: [], usage: { input_tokens: 5, output_tokens: 2 } } },
    ),
  ])
  on('tool.check', () => ({ decision: 'allow' }))
  await spawn($, 'opencode-agents:investigator')
  await step($)
  expect(JSON.parse(world.requests[0] ?? '{}').model).toBe('muse-spark-1.3-contributor')
  const write = await $.tool.check({ tool: 'Write', input: { file_path: '/work/x' }, agentId: 'a1' })
  expect(write.decision).toBe('deny')
})

test('the agent list says which model an agent of ours really runs on', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:worker', [])
  const labels: string[] = []
  on('ui.render', { component: 'AgentRow' }, (_, e, next) => (labels.push(e.props.label), next(e)))
  for (const surface of ['terminal', 'desktop'] as const) {
    const props = partial<never>({ id: 'a1', type: 'opencode-agents:worker', label: 'Adding count_words', status: 'running', rowIds: ['a1'], isHidden: false })
    await $.ui.render({ surface, component: 'AgentRow', requestId: 'a1', props })
  }
  expect(labels).toEqual(['[implementing · deepseek-v4.1-flash max] Adding count_words', '[implementing · deepseek-v4.1-flash max] Adding count_words'])
})

test('an agent call of ours carries a line naming its real models', async ($, on) => {
  mock.store(on)
  engine(on, 'opencode-agents:worker', [])
  const props = partial<never>({ tool_use_id: 't1', tool: 'Agent', input: { subagent_type: 'opencode-agents:worker', prompt: 'x' }, isRunning: true, isErrored: false, isInterrupted: false })
  const drawn = await $.ui.render({ surface: 'terminal', component: 'ToolUse', requestId: 't1', props })
  expect(JSON.stringify(drawn)).toContain('deepseek-v4.1-flash (max) implements, muse-spark-1.3-contributor (xhigh) reviews, up to 3 rounds')
  const other = await $.ui.render({ surface: 'terminal', component: 'ToolUse', requestId: 't2', props: partial<never>({ tool_use_id: 't2', tool: 'Agent', input: { subagent_type: 'general-purpose' }, isRunning: true, isErrored: false, isInterrupted: false }) })
  expect(JSON.stringify(other)).not.toContain('OpenCode Go')
})

test("after an agent's state is dropped, a failing step still never reaches Claude", async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:implementer', [{ code: 22, stderr: 'opencode-agents-status:401\n' }])
  on('agent.report', (_, e) => ({ text: e.text }))
  await spawn($, 'opencode-agents:implementer')
  await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:implementer', status: 'completed', text: 'Done.' }))
  world.forgetAgents()
  const { result } = await step($)
  expect(world.claudeSteps()).toBe(0)
  expect(result.answer).toContain('OpenCode Go rejected the API key')
})

test('a worker in review may not write files even when this process never saw its steps', async ($, on) => {
  mock.store(on)
  const world = engine(on, 'opencode-agents:worker', [])
  on('agent.report', (_, e) => ({ text: e.text }))
  await spawn($, 'opencode-agents:worker')
  await $.agent.report(partial({ agentId: 'a1', subagentType: 'opencode-agents:worker', status: 'completed', text: '' }))
  const submit = { report: 'Done.' }
  world.conversation.push(
    { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'mcp__opencode-agents__submit', input: submit }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: 'Submitted round 1 for review.' }] },
  )
  const edit = await $.tool.check({ tool: 'Edit', input: { file_path: '/work/a' }, agentId: 'a1' })
  expect(edit.decision).toBe('deny')
})
