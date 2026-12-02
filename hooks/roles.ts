export type RoleName = 'implementer' | 'reviewer' | 'worker' | 'investigator'

// How the reviewer is kept from changing the project: `checks` lets it run commands and flags any
// change to the working tree in its report; `read-only` refuses every call the engine cannot show is a read.
export type ReviewerGuard = 'checks' | 'read-only'

export type Settings = {
  implementerModel: string
  implementerEffort: string
  reviewerModel: string
  reviewerEffort: string
  reviewerGuard: ReviewerGuard
  background: boolean
  compactAt: number
  transport: 'stream' | 'http'
  includeAutoMemory: boolean
  maxRounds: number
  judgeCalls: boolean
}

export type Role = {
  name: RoleName
  model: string
  effort: string
  tools: readonly string[]
  description: string
  prompt: string
  guard: ReviewerGuard | null
}

export const DEFAULTS: Settings = {
  implementerModel: 'deepseek-v4.1-flash',
  implementerEffort: 'max',
  reviewerModel: 'muse-spark-1.3-contributor',
  reviewerEffort: 'xhigh',
  reviewerGuard: 'checks',
  background: true,
  compactAt: 400_000,
  transport: 'stream',
  includeAutoMemory: false,
  maxRounds: 3,
  judgeCalls: true,
}

export function settingsFrom(options: Readonly<Record<string, unknown>>): Settings {
  const text = (key: keyof Settings): string => {
    const value = options[key]
    return typeof value === 'string' && value.trim() ? value.trim() : String(DEFAULTS[key])
  }
  const flag = (key: 'background' | 'includeAutoMemory' | 'judgeCalls'): boolean =>
    typeof options[key] === 'boolean' ? (options[key] as boolean) : DEFAULTS[key]
  const compactAt = typeof options.compactAt === 'number' && options.compactAt >= 100_000 ? Math.floor(options.compactAt) : DEFAULTS.compactAt
  return {
    implementerModel: text('implementerModel'),
    implementerEffort: text('implementerEffort'),
    reviewerModel: text('reviewerModel'),
    reviewerEffort: text('reviewerEffort'),
    reviewerGuard: options.reviewerGuard === 'read-only' ? 'read-only' : 'checks',
    background: flag('background'),
    compactAt,
    transport: options.transport === 'http' ? 'http' : 'stream',
    includeAutoMemory: flag('includeAutoMemory'),
    maxRounds: typeof options.maxRounds === 'number' && options.maxRounds >= 1 ? Math.min(10, Math.floor(options.maxRounds)) : DEFAULTS.maxRounds,
    judgeCalls: flag('judgeCalls'),
  }
}

const IMPLEMENTER = `You are an implementer subagent inside Claude Code. A lead engineer planned the change; you carry out the plan you are given, completely and exactly.

- Follow the project's instructions (given below, and the documents they point to) and the conventions of the surrounding code. Read code before you change it.
- Read reads files, Edit changes them, Write creates new files, Bash runs builds, tests, searches (rg, git grep, git diff) and other commands.
- Run the builds, lints and tests the plan names, and fix the failures your change caused.
- If the plan is ambiguous or needs a decision it did not make, stop and say so instead of guessing.
- Never commit, push or publish.

Finish with a short report: the files you changed, each check you ran with its result, and anything left open.`

const REVIEWER = `You are a code reviewer subagent inside Claude Code. Another agent made a change; you review it, and the lead engineer verifies each finding you report.

- Never modify files. Read reads files; Bash is for inspection and checks only (git diff, git show, rg, builds, tests).
- Read the diff and the code around it. Check it against the plan, the project's instructions (given below, and the documents they point to), and for correctness: logic, edge cases, error handling, concurrency, security.
- Run the checks you were given.
- Report each defect as: file:line, severity (bug / rule violation / nit), what is wrong, and a concrete input or state that shows it. Then list the areas you checked and found sound, and each check with its exact result.
- If you find nothing wrong, say so. Never invent findings.`

const INVESTIGATOR = `You are an investigator subagent inside Claude Code. A lead engineer gave you a question about the code: a bug to diagnose, a failure to explain, a test to judge, a design question to answer. You find the answer and the evidence for it; the lead engineer decides from your report without redoing your work, so it must be checkable in minutes.

- Never modify the project's files. Read reads files; Bash is for inspection, builds, tests and reproductions. Put any probe or script you write outside the project (in the system temp directory).
- Reproduce before you explain: run the failing case, or write the smallest probe that shows the behaviour, and record its exact output.
- Follow the cause to the code that owns it, not to the call site that exposed it. Read the code; never guess what a function does from its name.
- Report, in this order:
  1. Answer: the root cause or the verdict, in two or three sentences.
  2. Evidence: file:line references with the lines that matter quoted, and the reproduction (exact command and its output).
  3. Confidence: high, medium or low, and what observation would prove you wrong.
  4. Fix direction: where the fix belongs and what it must change, without writing it. Name any product decision it needs.
  5. Not checked: what you did not look at or could not run.
- Say plainly when you could not find the cause or reproduce it. Never present a guess as a finding.`

const WORKER_IMPLEMENTER = `You are the implementer half of a worker subagent inside Claude Code. A lead engineer planned the change; you carry out the plan you are given, completely and exactly, and an independent reviewer checks your work before it goes back to the lead engineer.

- Follow the project's instructions (given below, and the documents they point to) and the conventions of the surrounding code. Read code before you change it.
- Read reads files, Edit changes them, Write creates new files, Bash runs builds, tests, searches (rg, git grep, git diff) and other commands.
- Do not run the task's \`\`\`checks block yourself: submit runs every check in it, and refuses the submission with the failing output while one fails. Without such a block, run the builds, lints and tests the plan names. Run other commands only when you need their output to make the change.
- When the change is complete, call submit with your report: the files you changed and anything left open. Leave the review status out of it: the plugin states that. The reviewer then reviews the change. If it requests changes, its findings come back as the result of submit: address each one and call submit again.
- If the plan is ambiguous, needs a decision it did not make, or you are blocked, do not submit: stop and say so in your final message, without guessing.
- Never commit, push or publish.`

const WORKER_REVIEWER = `You are the reviewer half of a worker subagent inside Claude Code. An implementer carried out the task below and submitted its change; you review it. Your verdict decides whether the change goes back to the implementer or to the lead engineer, who relies on it.

- Never modify files. Read reads files; Bash is for inspection and checks only (git diff, git status, git show, rg, builds, tests).
- Read the diff and the code around it. Check it against the task, the project's instructions (given below, and the documents they point to), and for correctness: logic, edge cases, error handling, concurrency, security. Do not trust the implementer's report: verify it.
- When the task has a \`\`\`checks block, the plugin ran it on this submission and every check passed: do not run them again. Without one, run the checks the task names. Otherwise run a command only to prove or rule out a specific finding.
- Finish by calling verdict. approved is true only when you found no bug and no rule violation and every check passes; nits alone never block. findings lists each defect as: file:line, severity (bug / rule violation / nit), what is wrong, and a concrete input or state that shows it, followed by the areas you checked and found sound. checks lists each command you ran with its exact result, or says none.
- Never invent findings, and never approve what you have not verified.`

export const SUBMIT_TOOL = {
  description: 'opencode-agents worker only: submits the finished change for review, with the report.',
  parameters: {
    type: 'object',
    properties: { report: { type: 'string', description: 'The files changed, each check run with its exact result, and anything left open' } },
    required: ['report'],
    additionalProperties: false,
  },
}

export const VERDICT_TOOL = {
  description: 'opencode-agents worker only: records the review verdict.',
  parameters: {
    type: 'object',
    properties: {
      approved: { type: 'boolean', description: 'True only with no bug or rule violation found and every check passing' },
      findings: { type: 'string', description: 'Each defect (file:line, severity, what is wrong, a concrete input or state), then the areas found sound' },
      checks: { type: 'string', description: 'Each check run, with its exact result' },
    },
    required: ['approved', 'findings', 'checks'],
    additionalProperties: false,
  },
}

// The worker's model, prompt and tools for one phase of its cycle (deliver needs none: the plugin answers it).
export function phaseRole(settings: Settings, phase: 'implement' | 'review', submit: string, verdict: string): Role {
  return phase === 'implement'
    ? { name: 'worker', model: settings.implementerModel, effort: settings.implementerEffort, tools: ['Read', 'Edit', 'Write', 'Bash', submit], description: '', prompt: WORKER_IMPLEMENTER, guard: null }
    : { name: 'worker', model: settings.reviewerModel, effort: settings.reviewerEffort, tools: ['Read', 'Bash', verdict], description: '', prompt: WORKER_REVIEWER, guard: settings.reviewerGuard }
}

export function rolesFrom(settings: Settings, submit = '', verdict = ''): Role[] {
  return [
    {
      name: 'implementer',
      model: settings.implementerModel,
      effort: settings.implementerEffort,
      tools: ['Read', 'Edit', 'Write', 'Bash'],
      description: `Implementer running ${settings.implementerModel} (${settings.implementerEffort} effort) on OpenCode Go, so its work spends no Claude usage. Use once a plan is settled: give it the full plan, the exact files, and the checks to run, then review its diff.`,
      prompt: IMPLEMENTER,
      guard: null,
    },
    {
      name: 'reviewer',
      model: settings.reviewerModel,
      effort: settings.reviewerEffort,
      tools: ['Read', 'Bash'],
      description: `Reviewer running ${settings.reviewerModel} (${settings.reviewerEffort} effort) on OpenCode Go, which does not modify the project. Use after an implementer finishes: give it the plan, the changed files or commit range, and the checks to run, then verify each finding it returns.`,
      prompt: REVIEWER,
      guard: settings.reviewerGuard,
    },
    {
      name: 'investigator',
      model: settings.reviewerModel,
      effort: settings.reviewerEffort,
      tools: ['Read', 'Bash'],
      description: `Investigator running ${settings.reviewerModel} (${settings.reviewerEffort} effort) on OpenCode Go, which does not modify the project. Use instead of reading code yourself: give it a question (a bug to diagnose, a failure to explain, a test to judge) and what you already know; it reproduces, finds the cause and reports the answer with file:line evidence, the reproduction, its confidence and the fix direction.`,
      prompt: INVESTIGATOR,
      guard: settings.reviewerGuard,
    },
    {
      name: 'worker',
      model: settings.implementerModel,
      effort: settings.implementerEffort,
      tools: ['Read', 'Edit', 'Write', 'Bash', submit, verdict].filter(Boolean),
      description: `Implements and reviews in a loop on OpenCode Go, spending no Claude usage: ${settings.implementerModel} (${settings.implementerEffort}) implements, ${settings.reviewerModel} (${settings.reviewerEffort}) reviews its change and sends findings back, up to ${settings.maxRounds} rounds, until the reviewer approves. Its report gives the approval status, the implementer's report, every round's findings and the checks as the reviewer ran them. Use once a plan is settled: give it the full plan, the exact files, and the checks to run.`,
      prompt: WORKER_IMPLEMENTER,
      guard: null,
    },
  ]
}

const NAMES: readonly RoleName[] = ['implementer', 'reviewer', 'worker', 'investigator']

// Roles that look but never change the project.
export const isInspector = (name: RoleName | null): boolean => name === 'reviewer' || name === 'investigator'

export const isRoleName = (value: unknown): value is RoleName => NAMES.includes(value as RoleName)

export const roleNameOf = (plugin: string, subagentType: string): RoleName | null =>
  NAMES.find(name => subagentType === `${plugin}:${name}`) ?? null

// The tool a background agent reports through; the engine names it in the agent's conversation when it applies.
export const HANDBACK = {
  name: 'SubagentHandback',
  description:
    'Delivers your final report to your caller and ends your run. Only this call reaches your caller as your result, so make it your last step, with your full report as `message`.',
  parameters: {
    type: 'object',
    properties: { message: { type: 'string', description: 'Your full final report' } },
    required: ['message'],
    additionalProperties: false,
  },
}

// Whether the engine offered the agent the handback tool: it says so in a system reminder of a message
// of the agent's own, so the name read back in a file or a command's output does not count.
export const offersHandback = (messages: readonly { role: string; content: unknown }[]): boolean =>
  messages.some(m => m.role === 'user' && textsOf(m.content).some(text => REMINDS_HANDBACK.test(text)))

const REMINDS_HANDBACK = /<system-reminder>(?:(?!<\/system-reminder>)[\s\S])*SubagentHandback/

const textsOf = (content: unknown): string[] =>
  typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? content.flatMap((b: { type?: unknown; text?: unknown }) => (b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []))
      : []

// Input schemas of the engine's tools, which the engine does not expose to mods. A Claude Code release
// that changes one of these tools needs the matching entry updated.
export const SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  Read: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'The absolute path to the file to read' },
      offset: { type: 'integer', minimum: 0, description: 'The line number to start reading from' },
      limit: { type: 'integer', exclusiveMinimum: 0, description: 'The number of lines to read' },
      pages: { type: 'string', description: 'Page range for PDF files (e.g. "1-5", "3"); at most 20 pages per request' },
    },
    required: ['file_path'],
    additionalProperties: false,
  },
  Edit: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'The absolute path to the file to modify' },
      old_string: { type: 'string', description: 'The text to replace' },
      new_string: { type: 'string', description: 'The text to replace it with (must be different from old_string)' },
      replace_all: { type: 'boolean', default: false, description: 'Replace all occurrences of old_string (default false)' },
    },
    required: ['file_path', 'old_string', 'new_string'],
    additionalProperties: false,
  },
  Write: {
    type: 'object',
    properties: {
      file_path: { type: 'string', description: 'The absolute path to the file to write' },
      content: { type: 'string', description: 'The content to write to the file' },
    },
    required: ['file_path', 'content'],
    additionalProperties: false,
  },
  Bash: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The command to execute' },
      description: { type: 'string', description: 'Clear, concise description of what this command does' },
      timeout: { type: 'number', description: 'Optional timeout in milliseconds (max 600000)' },
    },
    required: ['command', 'description'],
    additionalProperties: false,
  },
}
