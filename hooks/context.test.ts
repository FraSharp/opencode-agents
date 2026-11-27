import { expect, test } from 'claude-code/testing'
import { anchorOf, cutPoint, estimateTokens, transcriptOf, viewOf } from './context.js'
import type { ApiMessage } from './convert.js'

const call = (id: string): ApiMessage => ({ role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `/f${id}` } }] })
const result = (id: string, text: string): ApiMessage => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] })
const conversation: ApiMessage[] = [
  { role: 'user', content: 'Implement the plan.' },
  call('1'),
  result('1', 'a'.repeat(4000)),
  call('2'),
  result('2', 'b'.repeat(4000)),
  call('3'),
  result('3', 'c'),
]

test('the view keeps the task, the summary and the messages after it, alternating roles', () => {
  const summary = { text: 'Read f1 and f2.', covered: 5, anchor: anchorOf(conversation, 5) }
  const view = viewOf(conversation, summary)
  expect(view.map(m => m.role)).toEqual(['user', 'assistant', 'user'])
  expect(JSON.stringify(view[0])).toContain('Implement the plan.')
  expect(JSON.stringify(view[0])).toContain('Read f1 and f2.')
  expect(view.slice(1)).toEqual(conversation.slice(5))
})

test('a summary whose anchor no longer matches the transcript is ignored', () => {
  const stale = { text: 'old', covered: 5, anchor: 'nope' }
  expect(viewOf(conversation, stale)).toEqual(conversation)
  expect(viewOf(conversation, { text: 'x', covered: 99, anchor: 'nope' })).toEqual(conversation)
  expect(viewOf(conversation, null)).toEqual(conversation)
})

test('the cut keeps the newest messages that fit and lands on an assistant message', () => {
  expect(cutPoint(conversation, 1, 100)).toBe(5)
  expect(cutPoint(conversation, 1, 1_100)).toBe(3)
  expect(cutPoint(conversation, 4, 100)).toBe(null)
  expect(cutPoint(conversation, 1, 1_000_000)).toBe(null)
})

test('the transcript for the summariser names calls and clips long results', () => {
  const long = [call('9'), result('9', 'x'.repeat(7000))]
  const text = transcriptOf(long, 0, 2)
  expect(text).toContain('[called Read {"file_path":"/f9"}]')
  expect(text).toContain('[… 1000 more characters]')
  expect(estimateTokens('', conversation)).toBeGreaterThan(2000)
})
