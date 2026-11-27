import { expect, test } from 'claude-code/testing'
import type { ApiMessage } from './convert.js'
import { checksOf, finalReport, implementerView, loopOf, reviewerView } from './loop.js'

const SUBMIT = 'mcp__opencode-agents__submit'
const VERDICT = 'mcp__opencode-agents__verdict'
const P = 'opencode-agents'

const use = (id: string, name: string, input: unknown): ApiMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name, input }] })
const result = (id: string, text: string, isError = false): ApiMessage => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content: text, ...(isError ? { is_error: true } : {}) }],
})

const task: ApiMessage = { role: 'user', content: 'Rename foo to bar; run make test.' }
const implemented = [task, use('e1', 'Edit', { file_path: '/w/a' }), result('e1', 'ok')]
const submitted = [...implemented, use('s1', SUBMIT, { report: 'Renamed in a. make test: pass.' }), result('s1', 'Submitted round 1.')]
const reviewed = [
  ...submitted,
  use('r1', 'Bash', { command: 'git diff' }),
  result('r1', '-foo +bar'),
  use('v1', VERDICT, { approved: false, findings: 'a:3 bug: foo still used.', checks: 'make test: pass' }),
  result('v1', 'Changes requested.'),
]

test('the phase follows the submit and verdict calls in the transcript', () => {
  expect(loopOf(implemented, P, 3).phase).toBe('implement')
  expect(loopOf(submitted, P, 3).phase).toBe('review')
  expect(loopOf(reviewed, P, 3).phase).toBe('implement')
  expect(loopOf(reviewed, P, 1).phase).toBe('deliver')
  const refused = [...implemented, use('s1', SUBMIT, { report: '' }), result('s1', 'report must…', true)]
  expect(loopOf(refused, P, 3).phase).toBe('implement')
})

test('an approving verdict settles the loop, and work after the delivery starts a new cycle', () => {
  const approved = [...submitted, use('v1', VERDICT, { approved: true, findings: 'Sound.', checks: 'make test: pass' }), result('v1', 'Approved.')]
  expect(loopOf(approved, P, 3).phase).toBe('deliver')
  const followUp = [...approved, { role: 'assistant' as const, content: 'report' }, { role: 'user' as const, content: 'Also rename baz.' }]
  expect(loopOf(followUp, P, 3).phase).toBe('implement')
})

test('the implementer sees each review only as findings in its submit result', () => {
  const steered = [...reviewed.slice(0, 7), { role: 'user' as const, content: [{ type: 'text', text: 'Keep the old name as an alias.' }] }, ...reviewed.slice(7)]
  const view = implementerView(steered, loopOf(steered, P, 3))
  expect(view.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user'])
  const last = JSON.stringify(view.at(-1))
  expect(last).toContain('a:3 bug: foo still used.')
  expect(last).toContain('Keep the old name as an alias.')
  expect(JSON.stringify(view)).not.toContain('git diff')
})

test('the reviewer sees the task, the report and its own work, never the implementer\'s', () => {
  const working = [...submitted, use('r1', 'Bash', { command: 'git diff' }), result('r1', '-foo +bar')]
  const view = reviewerView(working, loopOf(working, P, 3))
  expect(view.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
  const head = JSON.stringify(view[0])
  expect(head).toContain('Rename foo to bar')
  expect(head).toContain('Renamed in a. make test: pass.')
  expect(JSON.stringify(view)).not.toContain('/w/a')
})

test('a second round shows the reviewer the earlier findings', () => {
  const again = [...reviewed, use('s2', SUBMIT, { report: 'Fixed a:3.' }), result('s2', 'Submitted round 2.')]
  const loop = loopOf(again, P, 3)
  expect(loop.phase).toBe('review')
  const head = JSON.stringify(reviewerView(again, loop)[0])
  expect(head).toContain('round 2')
  expect(head).toContain('a:3 bug: foo still used.')
})

test('the final report states the outcome and every round', () => {
  const again = [
    ...reviewed,
    use('s2', SUBMIT, { report: 'Fixed a:3.' }),
    result('s2', 'Submitted round 2.'),
    use('v2', VERDICT, { approved: true, findings: 'Sound.', checks: 'make test: pass' }),
    result('v2', 'Approved.\n\nThe working tree changed during the review.'),
  ]
  const report = finalReport(loopOf(again, P, 3), 3)
  expect(report).toContain('Approved by the reviewer after 2 rounds.')
  expect(report).toContain('Fixed a:3.')
  expect(report).toContain('### Round 1: changes requested\n\na:3 bug: foo still used.')
  expect(report).toContain('The working tree changed during the review.')
  const capped = finalReport(loopOf(reviewed, P, 1), 1)
  expect(capped).toContain('Not approved: the round limit (1) was reached')
})

test('the checks are the lines of the task\'s checks block', () => {
  const task: ApiMessage = { role: 'user', content: 'Do it.\n\n```checks\n# lint first\ncargo clippy -- -D warnings\n\ncargo test\n```\nThanks.' }
  expect(checksOf(task)).toEqual(['cargo clippy -- -D warnings', 'cargo test'])
  expect(checksOf({ role: 'user', content: 'No block.' })).toEqual([])
})

test('the final report leads with the checks the plugin ran', () => {
  const ran = [...implemented, use('s1', SUBMIT, { report: 'Done.' }), result('s1', 'Submitted round 1.\n\nChecks run by opencode-agents:\n$ make test\nexit 0'),
    use('v1', VERDICT, { approved: true, findings: 'Sound.', checks: 'make test: pass' }), result('v1', 'Approved.')]
  const report = finalReport(loopOf(ran, P, 3), 3)
  expect(report).toContain('## Checks, run by the plugin on the last submission (all passed)\n\n$ make test\nexit 0')
})

test('reminders the engine appended to a result stay out of the report', () => {
  const ran = [...implemented, use('s1', SUBMIT, { report: 'Done.' }), result('s1', 'Submitted round 1.\n\nChecks run by opencode-agents:\n$ make test\npassed (exit 0)\n<system-reminder>\n<total_tokens>9 left</total_tokens>\n</system-reminder>'),
    use('v1', VERDICT, { approved: true, findings: 'Sound.', checks: 'ok' }), result('v1', 'Approved.\n<system-reminder>x</system-reminder>')]
  const report = finalReport(loopOf(ran, P, 3), 3)
  expect(report).not.toContain('system-reminder')
  expect(report).toContain('$ make test\npassed (exit 0)')
})
