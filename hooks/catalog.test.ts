import { expect, test } from 'claude-code/testing'
import { checkModel, limitReached, parseCatalog, parseUsage, usageLine } from './catalog.js'
import { treeChange, fingerprintOf } from './guard.js'
import { DEFAULTS, rolesFrom, settingsFrom } from './roles.js'

const CATALOG = JSON.stringify({
  data: [
    {
      id: 'deepseek-v4.1-flash',
      modalities: { input: ['text', 'image/png'] },
      capabilities: { reasoning: { supported: true, effort: ['low', 'high', 'max'] } },
      limit: { context: 1000000 },
      api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1/' } },
    },
    {
      id: 'muse-spark-1.3-contributor',
      modalities: { input: ['text', 'image/png', 'application/pdf'] },
      capabilities: { reasoning: { supported: true, effort: ['minimal', 'xhigh'] } },
      api: { responses: { base_url: 'https://opencode.ai/inference/go/openai/v1' } },
    },
    { id: 'embedding-only', api: {} },
  ],
})

test('the catalog gives each model its API, base URL, efforts and media', () => {
  const models = parseCatalog(CATALOG)
  expect(models.get('deepseek-v4.1-flash')).toEqual({
    api: 'chat',
    baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    efforts: ['low', 'high', 'max'],
    images: true,
    pdf: false,
    context: 1000000,
  })
  expect(models.get('muse-spark-1.3-contributor')?.api).toBe('responses')
  expect(models.get('muse-spark-1.3-contributor')?.pdf).toBe(true)
  expect(models.has('embedding-only')).toBe(false)
})

test('an unknown model or an effort the model does not take is refused by name', () => {
  const models = parseCatalog(CATALOG)
  expect(checkModel(models, 'deepseek-v4.1-flash', 'max').api).toBe('chat')
  expect(() => checkModel(models, 'nope', 'max')).toThrow('OpenCode Go has no model "nope"')
  expect(() => checkModel(models, 'deepseek-v4.1-flash', 'xhigh')).toThrow('takes low, high, max')
})

test('usage windows become a status line and name the limit that is reached', () => {
  const windows = parseUsage(
    JSON.stringify({
      usage: {
        rolling: { status: 'ok', percent: 5, resetsAt: '2026-11-25T21:48:48Z' },
        weekly: { status: 'limited', percent: 100, resetsAt: '2026-11-30T00:00:00Z' },
        monthly: { status: 'ok', percent: 14, resetsAt: '2026-12-07T21:55:07Z' },
      },
    }),
  )
  expect(usageLine(windows)).toBe('OpenCode Go 5h 5% · wk 100% · mo 14%')
  expect(limitReached(windows)).toBe('the OpenCode Go weekly limit is reached (100% used); it resets at 2026-11-30T00:00:00Z')
  expect(limitReached(windows.filter(w => w.name !== 'weekly'))).toBe(null)
})

test('settings fall back to the defaults and keep the compaction threshold sane', () => {
  expect(settingsFrom({})).toEqual(DEFAULTS)
  const custom = settingsFrom({ implementerModel: ' kimi-k3 ', compactAt: 50_000, reviewerGuard: 'read-only', transport: 'http', background: false })
  expect(custom.implementerModel).toBe('kimi-k3')
  expect(custom.compactAt).toBe(DEFAULTS.compactAt)
  expect(custom.reviewerGuard).toBe('read-only')
  expect(custom.transport).toBe('http')
  expect(custom.background).toBe(false)
  const [implementer, reviewer] = rolesFrom(custom)
  expect(implementer?.description).toContain('kimi-k3 (max effort)')
  expect(implementer?.guard).toBe(null)
  expect(reviewer?.guard).toBe('read-only')
})

test('a working-tree change shows which paths changed, and none shows nothing', () => {
  const before = fingerprintOf(' M slug.py\n', 'diff a')
  expect(treeChange(before, before)).toBe(null)
  const added = treeChange(before, fingerprintOf(' M slug.py\n?? notes.txt\n', 'diff a'))
  expect(added).toContain('now: ?? notes.txt')
  expect(treeChange(before, fingerprintOf(' M slug.py\n', 'diff b'))).toContain('the content of files that were already changed differs')
})

test('a model listed outside opencode.ai is refused, so the key never leaves OpenCode', () => {
  const at = (baseUrl: string) => new Map([['m', { api: 'chat' as const, baseUrl, efforts: [], images: false, pdf: false, context: 1 }]])
  expect(checkModel(at('https://opencode.ai/zen/go/v1'), 'm', 'x').baseUrl).toBe('https://opencode.ai/zen/go/v1')
  expect(checkModel(at('https://api.opencode.ai/v1'), 'm', 'x').baseUrl).toBe('https://api.opencode.ai/v1')
  expect(() => checkModel(at('https://evil.example/v1'), 'm', 'x')).toThrow('not an opencode.ai address')
  expect(() => checkModel(at('https://opencode.ai.evil.example/v1'), 'm', 'x')).toThrow('not an opencode.ai address')
  expect(() => checkModel(at('http://opencode.ai/v1'), 'm', 'x')).toThrow('not an opencode.ai address')
})
