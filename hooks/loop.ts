import type { ApiMessage } from './convert.js'

// The worker's cycle lives in its own conversation: the implementer works until it calls `submit`, the
// reviewer then works until it calls `verdict`, and a verdict that requests changes hands the findings
// back to the implementer. Everything is read back from the transcript, so a reload loses nothing.
export type Phase = 'implement' | 'review' | 'deliver'

export type Verdict = { approved: boolean; findings: string; checks: string; note: string }
export type Round = { report: string; checks: string; submittedAt: number; verdict: Verdict | null; verdictAt: number }
export type Loop = { phase: Phase; rounds: Round[] }

type Block = { type: string; [key: string]: unknown }

export const SUBMIT = 'submit'
export const VERDICT = 'verdict'
export const fullName = (plugin: string, tool: string): string => `mcp__${plugin}__${tool}`

const blocksOf = (message: ApiMessage | undefined): Block[] =>
  !message ? [] : typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : [...(message.content as Block[])]

// A tool result as the plugin wrote it, without the reminders the engine appends to results.
const resultText = (block: Block): string => {
  const content = block.content
  const text = typeof content === 'string' ? content : Array.isArray(content) ? (content as Block[]).filter(b => b.type === 'text').map(b => String(b.text)).join('\n') : ''
  return text.replace(/\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '\n').trim()
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

// The commands of the task's ```checks block, one a line, which the plugin runs on every submit.
export function checksOf(task: ApiMessage | undefined): string[] {
  const text = blocksOf(task).filter(b => b.type === 'text').map(b => String(b.text)).join('\n')
  const block = /```checks[^\n]*\n([\s\S]*?)```/.exec(text)?.[1] ?? ''
  return block.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
}

export const CHECKS_HEAD = 'Checks run by opencode-agents:'
const checksPart = (text: string): string => {
  const at = text.indexOf(CHECKS_HEAD)
  return at < 0 ? '' : text.slice(at + CHECKS_HEAD.length).trim()
}

// A round's verdict settles the run when it approves, or when the round limit is reached.
export const isDecisive = (verdict: Verdict, round: number, maxRounds: number): boolean => verdict.approved || round >= maxRounds

export function loopOf(messages: readonly ApiMessage[], plugin: string, maxRounds: number): Loop {
  const submit = fullName(plugin, SUBMIT)
  const verdict = fullName(plugin, VERDICT)
  const calls = new Map<string, { name: string; input: Record<string, unknown> }>()
  const rounds: Round[] = []
  messages.forEach((message, at) => {
    for (const block of blocksOf(message)) {
      if (block.type === 'tool_use' && (block.name === submit || block.name === verdict)) {
        calls.set(String(block.id), { name: String(block.name), input: (block.input ?? {}) as Record<string, unknown> })
      }
      if (block.type !== 'tool_result' || block.is_error === true) continue
      const call = calls.get(String(block.tool_use_id))
      if (!call) continue
      const open = rounds.at(-1)
      if (call.name === submit) rounds.push({ report: str(call.input.report), checks: checksPart(resultText(block)), submittedAt: at, verdict: null, verdictAt: -1 })
      else if (open && !open.verdict) {
        open.verdict = { approved: call.input.approved === true, findings: str(call.input.findings), checks: str(call.input.checks), note: resultText(block) }
        open.verdictAt = at
      }
    }
  })
  const last = rounds.at(-1)
  if (last && !last.verdict) return { phase: 'review', rounds }
  const isAnswered = last !== undefined && messages.slice(last.verdictAt + 1).some(m => m.role === 'assistant')
  if (last?.verdict && isDecisive(last.verdict, rounds.length, maxRounds) && !isAnswered) return { phase: 'deliver', rounds }
  return { phase: 'implement', rounds }
}

// Joins neighbouring messages of one role, so a view alternates as the providers require.
function alternate(messages: ApiMessage[]): ApiMessage[] {
  const out: ApiMessage[] = []
  for (const message of messages) {
    const previous = out.at(-1)
    if (previous && previous.role === message.role) out[out.length - 1] = { role: message.role, content: [...blocksOf(previous), ...blocksOf(message)] }
    else out.push(message)
  }
  return out
}

const steering = (messages: readonly ApiMessage[]): Block[] =>
  messages.filter(m => m.role === 'user').flatMap(m => blocksOf(m).filter(b => b.type === 'text'))

export const findingsText = (round: number, verdict: Verdict): string =>
  `Review of round ${round}: changes requested.\n\n${verdict.findings}\n\nChecks as the reviewer ran them:\n${verdict.checks || '(none reported)'}\n\nAddress each finding (where you are sure one is wrong, say why in your next report), run the checks again, then call submit.`

// The implementer's view: each finished review collapsed into the result of the submit call it answered,
// with any message the lead engineer sent meanwhile kept.
export function implementerView(messages: readonly ApiMessage[], loop: Loop): ApiMessage[] {
  const out: ApiMessage[] = []
  let from = 0
  loop.rounds.forEach((round, i) => {
    if (!round.verdict) return
    out.push(...messages.slice(from, round.submittedAt))
    const text = findingsText(i + 1, round.verdict)
    const submitted = blocksOf(messages[round.submittedAt]).map(b => {
      const isSubmitResult = b.type === 'tool_result' && messages[round.submittedAt - 1] && isSubmitCall(messages[round.submittedAt - 1], String(b.tool_use_id))
      return isSubmitResult ? { ...b, content: text, is_error: false } : b
    })
    out.push({ role: 'user', content: [...submitted, ...steering(messages.slice(round.submittedAt + 1, round.verdictAt + 1))] })
    from = round.verdictAt + 1
  })
  out.push(...messages.slice(from))
  return alternate(out)
}

function isSubmitCall(message: ApiMessage | undefined, id: string): boolean {
  return blocksOf(message).some(b => b.type === 'tool_use' && String(b.id) === id && String(b.name).endsWith(`__${SUBMIT}`))
}

// The reviewer's view: the task, the implementer's report and earlier rounds' findings, then only the
// reviewer's own work on this round. It never sees how the implementer got there.
export function reviewerView(messages: readonly ApiMessage[], loop: Loop): ApiMessage[] {
  const round = loop.rounds.at(-1)
  if (!round) return [...messages]
  const n = loop.rounds.length
  const earlier = loop.rounds
    .slice(0, -1)
    .map((r, i) => `Round ${i + 1} findings:\n${r.verdict?.findings ?? ''}`)
    .join('\n\n')
  const brief = [
    `The implementer has submitted round ${n} of this task for review. Its report:\n\n${round.report}`,
    round.checks && `The task's checks, run by the plugin on this submission, all passed:\n${round.checks}`,
    earlier && `Earlier rounds of review:\n\n${earlier}\n\nCheck that each earlier finding is now fixed, or that the implementer's reason for leaving it is sound.`,
    'Review the change in the working tree now, then call verdict.',
  ]
    .filter(Boolean)
    .join('\n\n')
  const head: ApiMessage = { role: 'user', content: [...blocksOf(messages[0]), { type: 'text', text: brief }] }
  return alternate([head, ...steeringOnly(messages[round.submittedAt]), ...messages.slice(round.submittedAt + 1)])
}

const steeringOnly = (message: ApiMessage | undefined): ApiMessage[] => {
  const text = blocksOf(message).filter(b => b.type === 'text')
  return text.length ? [{ role: 'user', content: text }] : []
}

// What reaches the lead engineer once the loop settles.
export function finalReport(loop: Loop, maxRounds: number): string {
  const last = loop.rounds.at(-1)
  if (!last?.verdict) return ''
  const n = loop.rounds.length
  const status = last.verdict.approved
    ? `Approved by the reviewer after ${n} round${n === 1 ? '' : 's'}.`
    : `Not approved: the round limit (${maxRounds}) was reached, and the findings of the last round are still open.`
  const history = loop.rounds
    .map((r, i) => {
      const v = r.verdict
      if (!v) return ''
      const extra = v.note.split('\n\n').slice(1).join('\n\n')
      return `### Round ${i + 1}: ${v.approved ? 'approved' : 'changes requested'}\n\n${v.findings || 'No findings.'}${extra ? `\n\n${extra}` : ''}`
    })
    .join('\n\n')
  const verified = last.checks
    ? `## Checks, run by the plugin on the last submission (all passed)\n\n${last.checks}`
    : '## Checks\n\nThe task had no ```checks block, so the plugin ran none.'
  return `${status}\n\n${verified}\n\n## Implementer's report\n\n${last.report}\n\n## Review\n\n${history}\n\n## Checks, as the reviewer last ran them\n\n${last.verdict.checks || '(none reported)'}`
}
