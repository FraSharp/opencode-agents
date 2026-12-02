import type { EngineInterface, Register, RenderElement } from 'claude-code'
import { catalogOf, curlStreams, isTransient, statusOf, usageOf, viaCurl, viaHttp, type Target } from './api.js'
import { checkModel, limitReached, usageLine, type ModelInfo, type Window } from './catalog.js'
import { errorText, requestFor, StepFolder, type ApiMessage, type ReasoningMemory, type StepOutcome, type ToolDef } from './convert.js'
import { anchorOf, cutPoint, estimateTokens, transcriptOf, viewOf, type Summary } from './context.js'
import { dangerOf, fingerprintOf, treeChange } from './guard.js'
import { CHECKS_HEAD, checksOf, finalReport, fullName, implementerView, isDecisive, loopOf, reviewerView, SUBMIT, VERDICT, type Phase } from './loop.js'
import { HANDBACK, isInspector, isRoleName, offersHandback, phaseRole, roleNameOf, rolesFrom, SCHEMAS, settingsFrom, SUBMIT_TOOL, VERDICT_TOOL, type Role, type RoleName, type Settings } from './roles.js'

const STORE_PREFIX = 'agent:'
const SUMMARY_PREFIX = 'summary:'
const STORE_DAYS = 30
const USAGE_EVERY_MS = 60_000
// A transient failure before any output is tried again after 2, 4 and 8 seconds.
const ATTEMPTS = 4

// Per agent id: its role (null: an agent of no role of ours), the reasoning to replay, its system
// prompt (fixed for the agent's life, so the provider's prompt cache holds), its rolling summary, and
// the reviewer's working-tree fingerprint ('' where the tree is not a git repository).
const roles = new Map<string, RoleName | null>()
const summaries = new Map<string, Summary | null>()
const memories = new Map<string, ReasoningMemory>()
const systems = new Map<string, string>()
const snapshots = new Map<string, string>()
// Tool calls of these agents auto mode's server classifier gave no verdict on, by tool_use_id.
const unjudged = new Set<string>()
// How many of these agents' calls auto mode's classifier judged this session.
let judgedTotal = 0
// The last usage windows, for the one status line the usage and the judged count share.
let lastWindows: readonly Window[] = []
// The phase each worker's last step ran in, for the guards between steps.
const phases = new Map<string, Phase>()
// The round each worker is on, for its row in the agent list.
const rounds = new Map<string, number>()
let catalog: Promise<Map<string, ModelInfo>> | null = null
let streams: Promise<boolean> | null = null
let usageAt = 0
let isBillingWarned = false

const COMPACT = `Summarise the work below (and the summary so far, when one is given) so that you can continue the task from your summary alone. Keep: the task and the plan as given; what is done, with the files changed; the current state, including failing checks and their errors; decisions made and why; exact paths, names and commands still needed; what remains to do. Write it as notes to yourself.`

const UNREVIEWED = '[opencode-agents: the worker stopped before its review loop settled, so this report has not been reviewed.]'

const READ_ONLY = 'This agent is read-only: only calls Claude Code can show to be reads are allowed.'

const WRITERS = new Set(['Edit', 'Write', 'NotebookEdit'])

async function apiKey($: EngineInterface, configured: unknown): Promise<string> {
  const key = (typeof configured === 'string' && configured.trim()) || (await $.env.get('OPENCODE_API_KEY'))
  if (!key) throw new Error('no OpenCode Go API key: set one with `claude plugin configure opencode-agents`, or export OPENCODE_API_KEY')
  return key
}

async function remember($: EngineInterface, agentId: string, name: RoleName): Promise<void> {
  roles.set(agentId, name)
  await $.store.set(`${STORE_PREFIX}${agentId}`, { role: name, at: Date.now() })
}

// Recorded at spawn, kept across reloads and resumes in the store; the agent list is the last resort
// for an agent spawned while the record could not be written.
async function roleOf($: EngineInterface, agentId: string): Promise<RoleName | null> {
  const known = roles.get(agentId)
  if (known !== undefined) return known
  const stored = (await $.store.get(`${STORE_PREFIX}${agentId}`)) as { role?: unknown } | undefined
  if (isRoleName(stored?.role)) {
    roles.set(agentId, stored.role)
    return stored.role
  }
  const agent = (await $.agent.list()).find(a => a.id === agentId)
  if (!agent) return null
  const name = roleNameOf($.plugin.name, agent.type)
  if (name) await remember($, agentId, name)
  else roles.set(agentId, null)
  return name
}

async function prune($: EngineInterface): Promise<void> {
  const cutoff = Date.now() - STORE_DAYS * 86_400_000
  for (const key of await $.store.keys()) {
    if (!key.startsWith(STORE_PREFIX) && !key.startsWith(SUMMARY_PREFIX)) continue
    const entry = (await $.store.get(key)) as { at?: unknown } | undefined
    if (typeof entry?.at !== 'number' || entry.at < cutoff) await $.store.delete(key)
  }
}

async function modelOf($: EngineInterface, key: string, role: Role): Promise<ModelInfo> {
  catalog ??= catalogOf($, key).catch((error: unknown) => {
    catalog = null
    throw error
  })
  const models = await catalog
  // A model added to OpenCode Go after the list was read is found on the next step.
  if (!models.has(role.model)) catalog = null
  return checkModel(models, role.model, role.effort)
}

// The instruction files the session loaded (CLAUDE.md, AGENTS.md, rules), as a native subagent gets them.
async function instructionsOf($: EngineInterface, includeAutoMemory: boolean): Promise<string> {
  const usage = await $.session.usage({ breakdown: 'summary' })
  const parts: string[] = []
  for (const file of usage.context.breakdown?.memoryFiles ?? []) {
    if (file.type === 'AutoMem' && !includeAutoMemory) continue
    try {
      parts.push(`Contents of ${file.path} (${file.type.toLowerCase()} instructions):\n\n${(await $.fs.read(file.path)).trim()}`)
    } catch {
      // Removed since the session loaded it.
    }
  }
  return parts.join('\n\n')
}

async function systemOf($: EngineInterface, cacheKey: string, role: Role, includeAutoMemory: boolean): Promise<string> {
  const cached = systems.get(cacheKey)
  if (cached !== undefined) return cached
  const [cwd, machine, instructions] = await Promise.all([$.session.cwd(), $.session.machine(), instructionsOf($, includeAutoMemory)])
  const today = new Date().toISOString().slice(0, 10)
  const system = [
    role.prompt,
    `Environment: working directory ${cwd}; ${machine.sysname} ${machine.release} (${machine.machine}); today is ${today}. Use absolute paths with Read, Edit and Write.`,
    instructions && `# Instructions\n\n${instructions}`,
  ]
    .filter(Boolean)
    .join('\n\n')
  systems.set(cacheKey, system)
  return system
}

async function toolsOf($: EngineInterface, role: Role, messages: readonly ApiMessage[]): Promise<ToolDef[]> {
  const listed = new Map((await $.tool.list()).map(t => [t.name, t.description]))
  const tools: ToolDef[] = role.tools.flatMap(name => {
    const own = name.endsWith(`__${SUBMIT}`) ? SUBMIT_TOOL : name.endsWith(`__${VERDICT}`) ? VERDICT_TOOL : null
    if (own) return [{ name, description: own.description, parameters: own.parameters }]
    const parameters = SCHEMAS[name]
    const description = listed.get(name)
    return parameters && description !== undefined ? [{ name, description, parameters }] : []
  })
  return offersHandback(messages) ? [...tools, HANDBACK] : tools
}

async function fingerprint($: EngineInterface): Promise<string> {
  const cwd = await $.session.cwd()
  const status = await $.process.run(['git', '-C', cwd, 'status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30_000 })
  if (status.exitCode !== 0) return ''
  const diff = await $.process.run(['git', '-C', cwd, 'diff', 'HEAD', '--no-ext-diff', '--binary'], { timeoutMs: 30_000 })
  return fingerprintOf(status.stdout, diff.stdout)
}

// Why a call is refused: a reviewer, or a worker in its review phase, never writes files, and under the
// read-only guard runs only what the engine shows to be a read.
function guardOf(name: RoleName | null, phase: Phase | undefined, tool: string, isReadOnly: boolean, guard: 'checks' | 'read-only'): string | null {
  const isReviewing = isInspector(name) || (name === 'worker' && phase === 'review')
  if (!isReviewing) return null
  if (WRITERS.has(tool)) return 'This agent never modifies files.'
  return guard === 'read-only' && !isReadOnly ? READ_ONLY : null
}

// The worker's phase, read back from its transcript when this process has not seen a step of it (a reload).
async function phaseOf($: EngineInterface, agentId: string, maxRounds: number): Promise<Phase | undefined> {
  const known = phases.get(agentId)
  if (known) return known
  const read = await $.session.messages({ as: 'api', agentId })
  if (!Array.isArray(read)) return undefined
  const phase = loopOf(read as unknown as ApiMessage[], $.plugin.name, maxRounds).phase
  phases.set(agentId, phase)
  return phase
}

// Whether the worker's last message was the plugin's delivery of a settled loop.
async function isDelivered($: EngineInterface, agentId: string, maxRounds: number): Promise<boolean> {
  const read = await $.session.messages({ as: 'api', agentId })
  if (!Array.isArray(read)) return false
  const messages = read as unknown as ApiMessage[]
  const last = messages.findLastIndex(m => m.role === 'assistant')
  return last > 0 && loopOf(messages.slice(0, last), $.plugin.name, maxRounds).phase === 'deliver'
}

const TAIL = 1500

// Runs the task's checks as the worker's own Bash calls, each exactly as written so the session's
// permission rules and auto mode judge it as they would the command typed by hand; stops at the
// first that fails. Success is the engine's own verdict on the call (no error, not interrupted, not
// timed out), never a model's account of it.
async function runChecks($: EngineInterface, agentId: string, commands: readonly string[]): Promise<{ passed: boolean; text: string }> {
  const lines: string[] = []
  for (const command of commands) {
    const ran = await $.agent.call({ tool: 'Bash', input: { command, description: 'Run a check the task names', timeout: 600_000 }, agentId })
    if (ran.deny !== undefined) {
      lines.push(`$ ${command}\nnot run: ${ran.deny}\n(The session's permissions refused this check. Do not work around it: report that the check needs permission.)`)
      return { passed: false, text: lines.join('\n\n') }
    }
    const record = (ran.result ?? {}) as { stdout?: unknown; stderr?: unknown; interrupted?: unknown; timedOutAfterMs?: unknown; backgroundTaskId?: unknown }
    const output = typeof record.stdout === 'string' ? [record.stdout, typeof record.stderr === 'string' ? record.stderr : ''].filter(Boolean).join('\n') : (ran.text ?? '')
    const code = /^Exit code (\d+)/m.exec(ran.text ?? '')?.[1]
    const failure =
      record.timedOutAfterMs !== undefined || record.backgroundTaskId !== undefined
        ? 'timed out'
        : record.interrupted === true
          ? 'interrupted'
          : ran.isError === true
            ? `failed${code ? ` (exit ${code})` : ''}`
            : null
    const body = output.trimEnd()
    const tail = body.length > TAIL ? `[… ${body.length - TAIL} characters before]\n${body.slice(-TAIL)}` : body
    const shown = failure ? tail : tail.split('\n').slice(-5).join('\n')
    lines.push(`$ ${command}\n${failure ?? 'passed (exit 0)'}${shown ? `\n${shown}` : ''}`)
    if (failure) return { passed: false, text: lines.join('\n\n') }
  }
  return { passed: true, text: lines.join('\n\n') }
}

type LoopCall = { tool: string; agentId?: string; [key: string]: unknown }

// The worker's submit and verdict calls, answered by the plugin: each moves the loop to its next phase.
async function loopCall($: EngineInterface, e: LoopCall, settings: Settings) {
  if (e.agentId === undefined || (await roleOf($, e.agentId)) !== 'worker') return { deny: 'Only the opencode-agents worker uses this tool.' }
  const read = await $.session.messages({ as: 'api', agentId: e.agentId })
  if (!Array.isArray(read)) return { deny: `cannot read the worker's conversation: ${read.deny}` }
  const loop = loopOf(read as unknown as ApiMessage[], $.plugin.name, settings.maxRounds)
  if (e.tool.endsWith(`__${SUBMIT}`)) {
    if (loop.phase !== 'implement') return { deny: 'submit belongs to the implementing phase.' }
    if (typeof e.report !== 'string' || !e.report.trim()) return { deny: 'report must say what changed and how each check went.' }
    const checks = await runChecks($, e.agentId, checksOf((read as unknown as ApiMessage[])[0]))
    if (!checks.passed) return { deny: `A check failed, so the change was not submitted. Fix it, then submit again.\n\n${checks.text}` }
    if (settings.reviewerGuard === 'checks') snapshots.set(e.agentId, await fingerprint($))
    phases.set(e.agentId, 'review')
    const ran = checks.text ? `\n\n${CHECKS_HEAD}\n${checks.text}` : ''
    return { result: `Submitted round ${loop.rounds.length + 1} for review. The reviewer's findings, if any, come back to you here.${ran}` }
  }
  if (loop.phase !== 'review') return { deny: 'verdict belongs to the review phase.' }
  if (typeof e.approved !== 'boolean' || typeof e.findings !== 'string' || typeof e.checks !== 'string') {
    return { deny: 'verdict takes approved (boolean), findings (string) and checks (string).' }
  }
  if (!e.approved && !e.findings.trim()) return { deny: 'Without approval, findings must list what blocks it.' }
  const before = snapshots.get(e.agentId)
  snapshots.delete(e.agentId)
  const change = before ? treeChange(before, await fingerprint($)) : null
  const verdict = { approved: e.approved, findings: e.findings, checks: e.checks, note: '' }
  const isSettled = isDecisive(verdict, loop.rounds.length, settings.maxRounds)
  phases.set(e.agentId, isSettled ? 'deliver' : 'implement')
  const outcome = e.approved
    ? 'Approved: the report goes to the lead engineer.'
    : isSettled
      ? `The round limit (${settings.maxRounds}) is reached: the open findings go to the lead engineer.`
      : 'Changes requested: the findings go back to the implementer.'
  return { result: change ? `${outcome}\n\n${change}` : outcome }
}

// What the agent list and the transcript show for an agent of ours: Claude Code names its nominal model
// (Haiku), so the real one is said beside it.
function tagOf(name: RoleName, settings: Settings, phase: Phase | undefined, round: number | undefined): string {
  const implementer = `${settings.implementerModel} ${settings.implementerEffort}`
  const reviewer = `${settings.reviewerModel} ${settings.reviewerEffort}`
  if (name === 'implementer') return implementer
  if (name !== 'worker') return reviewer
  const r = round ? ` r${round}` : ''
  return phase === 'review' ? `reviewing${r} · ${reviewer}` : phase === 'deliver' ? `delivering${r}` : `implementing${r} · ${implementer}`
}

function lineOf(name: RoleName, settings: Settings): string {
  const implementer = `${settings.implementerModel} (${settings.implementerEffort})`
  const reviewer = `${settings.reviewerModel} (${settings.reviewerEffort})`
  const runs =
    name === 'worker'
      ? `${implementer} implements, ${reviewer} reviews, up to ${settings.maxRounds} rounds`
      : name === 'implementer'
        ? implementer
        : `${reviewer}, read-only`
  return `runs on OpenCode Go: ${runs}; the Haiku label is nominal, no Claude request is made`
}

async function explain($: EngineInterface, key: string, error: unknown): Promise<string> {
  const message = errorText(error)
  const status = statusOf(error)
  if (status === 401) {
    return 'OpenCode Go rejected the API key (expired or revoked): set a new one with `claude plugin configure opencode-agents`'
  }
  if (status === 403) return `this key is not covered by an OpenCode Go subscription: ${message}`
  const windows = await usageOf($, key).catch(() => null)
  return (windows && limitReached(windows)) ?? message
}

function showStatus($: EngineInterface): void {
  const judged = judgedTotal > 0 ? ` · auto mode judged ${judgedTotal}` : ''
  $.ui.status(`${lastWindows.length > 0 ? usageLine(lastWindows) : 'OpenCode Go'}${judged}`)
}

async function showUsage($: EngineInterface, key: string): Promise<void> {
  if (Date.now() - usageAt < USAGE_EVERY_MS) return
  usageAt = Date.now()
  const windows = await usageOf($, key).catch(() => null)
  if (!windows) return
  lastWindows = windows
  showStatus($)
}

async function transportOf($: EngineInterface, wanted: 'stream' | 'http'): Promise<'stream' | 'http'> {
  if (wanted === 'http') return 'http'
  streams ??= curlStreams($)
  return (await streams) ? 'stream' : 'http'
}

// Drops an agent's per-run state once it reports; a resumed agent rebuilds it from the store and its transcript.
function forget(agentId: string): void {
  for (const map of [roles, summaries, memories, snapshots, phases, rounds]) map.delete(agentId)
  for (const key of systems.keys()) if (key === agentId || key.startsWith(`${agentId}:`)) systems.delete(key)
}

function memoryOf(agentId: string): ReasoningMemory {
  let memory = memories.get(agentId)
  if (!memory) {
    memory = new Map()
    memories.set(agentId, memory)
  }
  return memory
}

const settled = (e: { turnId: string; index: number }, outcome: StepOutcome, model: string) => {
  const usage = outcome.usage && { ...outcome.usage, model: `opencode-go/${model}` }
  return {
    result: {
      turnId: e.turnId,
      index: e.index,
      answer: outcome.answer,
      toolUses: outcome.toolUses.map(t => ({ name: t.name, input: t.input })),
      stopReason: outcome.stopReason,
      usage,
    },
    stop: { kind: 'stop' as const, stopReason: outcome.stopReason, usage },
  }
}

// The settled loop's report, answered by the plugin with no model asked: through the handback tool
// when the agent runs in the background, as its final message otherwise.
async function* deliver(e: { turnId: string; index: number }, report: string, transcript: readonly ApiMessage[]) {
  const isHandback = offersHandback(transcript)
  const id = `toolu_opencode_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const outcome: StepOutcome = isHandback
    ? { answer: '', toolUses: [{ id, name: HANDBACK.name, input: { message: report } }], stopReason: 'tool_use', usage: null, reasoning: undefined, billing: null }
    : { answer: report, toolUses: [], stopReason: 'end_turn', usage: null, reasoning: undefined, billing: null }
  if (isHandback) {
    yield { kind: 'tool' as const, index: 0, id, name: HANDBACK.name }
    yield { kind: 'input' as const, index: 0, json: JSON.stringify({ message: report }) }
  } else {
    yield { kind: 'text' as const, index: 0, text: report }
  }
  const { result, stop } = settled(e, outcome, 'opencode-agents')
  yield stop
  return result
}

// One tool-less request to the role's model, answered as text.
async function complete($: EngineInterface, target: Target, info: ModelInfo, transport: 'stream' | 'http'): Promise<string> {
  const folder = new StepFolder(info.api)
  for await (const event of transport === 'stream' ? viaCurl($, target) : viaHttp($, target)) folder.fold(event)
  const text = folder.outcome().answer.trim()
  if (!text) throw new Error('the model returned an empty summary')
  return text
}

async function summaryOf($: EngineInterface, agentId: string): Promise<Summary | null> {
  if (summaries.has(agentId)) return summaries.get(agentId) ?? null
  const stored = (await $.store.get(`${SUMMARY_PREFIX}${agentId}`)) as Partial<Summary> | undefined
  const summary =
    typeof stored?.text === 'string' && typeof stored.covered === 'number' && typeof stored.anchor === 'string'
      ? { text: stored.text, covered: stored.covered, anchor: stored.anchor }
      : null
  summaries.set(agentId, summary)
  return summary
}

async function forgetSummary($: EngineInterface, agentId: string): Promise<void> {
  summaries.set(agentId, null)
  await $.store.delete(`${SUMMARY_PREFIX}${agentId}`)
}

type Summarising = {
  agentId: string
  role: Role
  info: ModelInfo
  key: string
  transport: 'stream' | 'http'
  messages: readonly ApiMessage[]
  previous: Summary | null
  keepTokens: number
  signal: AbortSignal
}

// Folds the messages between the last summary and the newest ones into a new rolling summary, with the
// agent's own model; the engine's compaction is never needed, so no Claude model summarises the agent.
async function summarise($: EngineInterface, job: Summarising): Promise<Summary | null> {
  const previous = job.previous && viewOf(job.messages, job.previous).length < job.messages.length ? job.previous : null
  const from = previous?.covered ?? 1
  const cut = cutPoint(job.messages, from, job.keepTokens)
  if (cut === null) return previous
  $.ui.log(`opencode-agents: summarising ${job.role.name} ${job.agentId} messages ${from}-${cut} with ${job.role.model}`, { to: 'debug' })
  const text = `${previous ? `Summary so far:\n\n${previous.text}\n\n` : ''}Work since:\n\n${transcriptOf(job.messages, from, cut)}`
  const target: Target = {
    url: `${job.info.baseUrl}/${job.info.api === 'chat' ? 'chat/completions' : 'responses'}`,
    key: job.key,
    session: job.agentId,
    body: requestFor(job.info.api, job.role.model, job.role.effort, COMPACT, [{ role: 'user', content: text }], [], new Map(), job.info),
    signal: job.signal,
  }
  const summary = { text: await complete($, target, job.info, job.transport), covered: cut, anchor: anchorOf(job.messages, cut) }
  summaries.set(job.agentId, summary)
  await $.store.set(`${SUMMARY_PREFIX}${job.agentId}`, { ...summary, at: Date.now() })
  return summary
}

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    const settings = settingsFrom(options)
    const submit = fullName($.plugin.name, SUBMIT)
    const verdict = fullName($.plugin.name, VERDICT)
    // Deferred, so the main session's prompt does not carry them; the worker gets their schemas from turn.step.
    await $.tool.register({ name: SUBMIT, description: SUBMIT_TOOL.description, inputSchema: SUBMIT_TOOL.parameters, isDeferred: true })
    await $.tool.register({ name: VERDICT, description: VERDICT_TOOL.description, inputSchema: VERDICT_TOOL.parameters, isDeferred: true })
    for (const role of rolesFrom(settings, submit, verdict)) {
      await $.agent.register({
        name: role.name,
        description: role.description,
        prompt: role.prompt,
        tools: role.tools,
        // Never asked: every step of these agents is answered by the turn.step hook below.
        model: 'haiku',
        effort: role.effort,
        ...(settings.background ? { background: true as const } : {}),
      })
    }
    await prune($).catch(() => undefined)
    return started
  })

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    const name = roleNameOf($.plugin.name, e.subagentType)
    if (name && spawned.agentId) await remember($, spawned.agentId, name)
    return spawned
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    const name = agentId === undefined ? null : await roleOf($, agentId)
    if (agentId === undefined || name === null) return yield* next(e)

    const settings = settingsFrom(options)
    const read = await $.session.messages({ as: 'api', agentId })
    if (!Array.isArray(read)) throw new Error(`cannot read the agent's conversation: ${read.deny}`)
    const transcript = read as unknown as ApiMessage[]

    let role: Role | undefined
    let messages = transcript
    let phase: Phase | null = null
    if (name === 'worker') {
      const loop = loopOf(transcript, $.plugin.name, settings.maxRounds)
      phase = loop.phase
      phases.set(agentId, phase)
      rounds.set(agentId, loop.rounds.length + (phase === 'implement' ? 1 : 0))
      if (phase === 'deliver') return yield* deliver(e, finalReport(loop, settings.maxRounds), transcript)
      role = phaseRole(settings, phase, fullName($.plugin.name, SUBMIT), fullName($.plugin.name, VERDICT))
      messages = phase === 'review' ? reviewerView(transcript, loop) : implementerView(transcript, loop)
    } else {
      role = rolesFrom(settings).find(r => r.name === name)
    }
    if (!role) throw new Error(`no role ${name}`)
    const key = await apiKey($, options.apiKey)
    const info = await modelOf($, key, role)
    const [system, tools, transport] = await Promise.all([
      systemOf($, phase ? `${agentId}:${phase}` : agentId, role, settings.includeAutoMemory),
      toolsOf($, role, transcript),
      transportOf($, settings.transport),
    ])
    if (isInspector(name) && role.guard === 'checks' && !snapshots.has(agentId)) snapshots.set(agentId, await fingerprint($))

    // Below the provider's window and the session's own compaction window, so the engine never compacts first.
    const { window } = (await $.session.usage()).context
    const threshold = Math.min(settings.compactAt, Math.floor(info.context * 0.8), Math.floor((window || info.context) * 0.8))
    // A review round starts from a fresh view of its own, so only the implementing view keeps a rolling summary.
    let summary = phase === 'review' ? null : await summaryOf($, agentId)
    if (phase !== 'review' && estimateTokens(system, viewOf(messages, summary)) > threshold) {
      const job = { agentId, role, info, key, transport, messages, previous: summary, keepTokens: Math.floor(threshold / 4), signal: next.signal }
      summary = await summarise($, job)
    }

    $.ui.log(`opencode-agents: ${name}${phase ? ` (${phase})` : ''} ${agentId} step ${e.index} of turn ${e.turnId} → ${role.model} (${role.effort})`, { to: 'debug' })
    const memory = memoryOf(agentId)
    const target: Target = {
      url: `${info.baseUrl}/${info.api === 'chat' ? 'chat/completions' : 'responses'}`,
      key,
      session: agentId,
      body: requestFor(info.api, role.model, role.effort, system, viewOf(messages, summary), tools, memory, info),
      signal: next.signal,
    }
    const cancelled = { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }

    let isShown = false
    for (let attempt = 1; ; attempt++) {
      const folder = new StepFolder(info.api)
      let outcome: StepOutcome
      try {
        for await (const event of transport === 'stream' ? viaCurl($, target) : viaHttp($, target)) {
          for (const chunk of folder.fold(event)) {
            isShown = true
            yield chunk
          }
        }
        if (next.signal.aborted) return cancelled
        outcome = folder.outcome()
      } catch (error) {
        if (next.signal.aborted) return cancelled
        if (!isShown && isTransient(error) && attempt < ATTEMPTS) {
          await $.clock.sleep(1000 * 2 ** attempt)
          continue
        }
        const reason = await explain($, key, error)
        if (!isShown) throw new Error(reason)
        const note = `\n\n[opencode-agents: the response was cut short: ${reason}]`
        yield { kind: 'text', index: folder.block('note'), text: note }
        const cut = folder.cut()
        outcome = { ...cut, answer: cut.answer + note }
      }

      const first = outcome.toolUses[0]
      if (outcome.reasoning !== undefined && first) memory.set(first.id, outcome.reasoning)
      if (outcome.billing && outcome.billing !== 'go' && !isBillingWarned) {
        isBillingWarned = true
        $.ui.toast(`OpenCode Go allowance used up: ${role.model} is now billed to your OpenCode ${outcome.billing}.`)
      }
      const { result, stop } = settled(e, outcome, role.model)
      yield stop
      await showUsage($, key)
      return result
    }
  }).catch(async function* ($, e, next) {
    // Never let a step of these agents fall through to a Claude request: end it with the error instead.
    if (e.agentId === undefined || !(await roleOf($, e.agentId).catch(() => roles.get(e.agentId ?? '')))) return yield* next(e)
    const text = `opencode-agents: ${errorText(next.error)}`
    yield { kind: 'text', index: 0, text }
    yield { kind: 'stop', stopReason: 'end_turn', usage: null }
    return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
  })

  on('ui.render', { component: 'AgentRow' }, ($, e, next) => {
    const name = roleNameOf($.plugin.name, e.props.type)
    if (!name) return next(e)
    const tag = tagOf(name, settingsFrom(options), phases.get(e.props.id), rounds.get(e.props.id))
    return next({ ...e, props: { ...e.props, label: `[${tag}] ${e.props.label}` } })
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const input = e.props.input as { subagent_type?: unknown } | undefined
    const name = e.props.tool === 'Agent' && typeof input?.subagent_type === 'string' ? roleNameOf($.plugin.name, input.subagent_type) : null
    if (!name) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const row = await next(e)
    return h(Box, { flexDirection: 'column' }, row, h(Text, { dimColor: true }, `  ${lineOf(name, settingsFrom(options))}`)) as RenderElement
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const completed = await next(e)
    if (e.agentId !== undefined) memories.delete(e.agentId)
    return completed
  })

  on('tool.check', async ($, e, next) => {
    if (e.agentId === undefined) return next(e)
    const name = await roleOf($, e.agentId)
    const phase = name === 'worker' ? await phaseOf($, e.agentId, settingsFrom(options).maxRounds) : undefined
    const reason = guardOf(name, phase, e.tool, e.isReadOnly === true, settingsFrom(options).reviewerGuard)
    return reason ? { decision: 'deny', reason } : next(e)
  }).catch(($, e, next) => {
    const reason = e.agentId === undefined ? null : guardOf(roles.get(e.agentId) ?? null, phases.get(e.agentId), e.tool, e.isReadOnly === true, settingsFrom(options).reviewerGuard)
    return reason ? { decision: 'deny', reason } : next(e)
  })

  // Auto mode's server classifier judges a call by the model request that produced it, and these agents'
  // requests never reach it, so it gives no verdict and the call is refused. Such a call is run again as
  // the agent's own call through `$.agent.call`, where the engine's classifier judges it from the agent's
  // conversation; its verdict stands, so nothing runs unjudged.
  // A verdict with no plugin is a classifier's, a small Claude request, counted on the status line.
  on('tool.judge', async ($, e, next) => {
    // Each verdict is a Claude request carrying the agent's conversation, so a read is allowed here without
    // one. Only Read, and a Bash command Claude Code itself holds read-only: another tool's word proves nothing.
    // With judgeCalls off, no classifier request is spent on these agents: a local rule list refuses the dangerous calls.
    const isRead = e.isReadOnly === true && (e.tool === 'Read' || e.tool === 'Bash')
    const isUnjudgedByChoice = !settingsFrom(options).judgeCalls
    if ((isRead || isUnjudgedByChoice) && e.agentId !== undefined && (await roleOf($, e.agentId))) {
      const danger = isUnjudgedByChoice ? dangerOf(e.tool, (e.input ?? {}) as Record<string, unknown>, await $.session.cwd()) : null
      if (danger) return { decision: 'deny', reason: danger }
      // A hook's allow stands in for the classifier only on this plugin's own `$.agent.call`; on the model's
      // call auto mode still wants a server verdict and refuses, so `tool.call` runs it again as ours.
      if (next.origin.plugin !== $.plugin.name) unjudged.add(e.tool_use_id)
      return { decision: 'allow' }
    }
    const verdict = await next(e)
    const isUnjudged = verdict.decision === 'ask' && verdict.plugin === undefined && next.origin.plugin === 'engine'
    const isJudged = verdict.plugin === undefined && (verdict.decision === 'allow' || verdict.decision === 'deny')
    if ((!isUnjudged && !isJudged) || e.agentId === undefined || !(await roleOf($, e.agentId))) return verdict
    if (isUnjudged) {
      unjudged.add(e.tool_use_id)
      return verdict
    }
    judgedTotal++
    showStatus($)
    return verdict
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    // A report has no server verdict either, and would reach the caller flagged as unreviewed: it goes
    // straight through `$.agent.call`, so the engine's classifier reviews it as it would a native agent's.
    if (e.tool === fullName($.plugin.name, SUBMIT) || e.tool === fullName($.plugin.name, VERDICT)) return loopCall($, e, settingsFrom(options))
    if (e.tool === HANDBACK.name && e.agentId !== undefined && (await roleOf($, e.agentId))) {
      const { tool, tool_use_id: _id, agentId, requestMeta: _meta, consent: _consent, ...input } = e as typeof e & { consent?: string }
      return $.agent.call({ tool, input, agentId })
    }
    const ran = await next(e)
    // A refusal reaches here as a deny or as an error result, depending on where the engine settled it.
    const isRefused = ran.deny !== undefined || ran.isError === true
    if (!isRefused || e.agentId === undefined || !unjudged.delete(e.tool_use_id)) return ran
    const { tool, tool_use_id: _id, agentId, requestMeta: _meta, consent: _consent, ...input } = e as typeof e & { consent?: string }
    $.ui.log(`opencode-agents: ${tool} ${e.tool_use_id} had no server verdict; judging it as the agent's own call`, { to: 'debug' })
    return $.agent.call({ tool, input, agentId })
  }).catch(($, e, next) => next(e))

  on('agent.report', async ($, e, next) => {
    const report = await next(e)
    const name = roleNameOf($.plugin.name, e.subagentType)
    const before = snapshots.get(e.agentId)
    forget(e.agentId)
    if (report.consumed !== undefined || name === null) return report
    if (name === 'worker') {
      return (await isDelivered($, e.agentId, settingsFrom(options).maxRounds)) ? report : { ...report, text: `${UNREVIEWED}\n\n${report.text}` }
    }
    const change = before && isInspector(name) ? treeChange(before, await fingerprint($)) : null
    return change ? { ...report, text: `${report.text}\n\n${change}` } : report
  }).catch(($, e, next) => next(e))

  on('session.compact', async ($, e, next) => {
    const agentId = e.agentId
    const name = agentId === undefined ? null : await roleOf($, agentId)
    if (agentId === undefined || name === null) return next(e)
    const settings = settingsFrom(options)
    const role = rolesFrom(settings).find(r => r.name === name)
    if (!role) return next(e)
    const key = await apiKey($, options.apiKey)
    const info = await modelOf($, key, role)
    const transcript = e.messages
      .map(m => {
        const calls = m.toolUses.map(t => `[${t.tool} ${JSON.stringify(t.input)}]\n${t.text ?? ''}`).join('\n')
        return `## ${m.role}\n${m.text}${calls ? `\n${calls}` : ''}`
      })
      .join('\n\n')
    $.ui.log(`opencode-agents: compacting ${name} ${agentId} (${e.trigger}) with ${role.model}`, { to: 'debug' })
    const instructions = e.instructions ? `${COMPACT}\n\n${e.instructions}` : COMPACT
    const target: Target = {
      url: `${info.baseUrl}/${info.api === 'chat' ? 'chat/completions' : 'responses'}`,
      key,
      session: agentId,
      body: requestFor(info.api, role.model, role.effort, instructions, [{ role: 'user', content: transcript }], [], new Map(), info),
      signal: next.signal,
    }
    const summary = await complete($, target, info, await transportOf($, settings.transport))
    memories.delete(agentId)
    await forgetSummary($, agentId)
    return { messages: [{ role: 'user', text: `Summary of the work so far:\n\n${summary}`, toolUses: [] }] }
  }).catch(async ($, e, next) => {
    // The plugin keeps these agents' context under its own threshold, so skipping is safe; a Claude summary is not wanted.
    if (next.called || e.agentId === undefined || !(await roleOf($, e.agentId).catch(() => roles.get(e.agentId ?? '')))) return next(e)
    return { skip: `opencode-agents could not summarise: ${errorText(next.error)}` }
  })
}
