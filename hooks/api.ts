import type { EngineInterface } from 'claude-code'
import { parseCatalog, parseUsage, type ModelInfo, type Window } from './catalog.js'
import { EventStream } from './convert.js'

const CATALOG = 'https://opencode.ai/zen/go/v1/models'
const USAGE = 'https://opencode.ai/inference/go/v1/usage'
export const USER_AGENT = 'claude-code-opencode-agents/0.1.0'
const STATUS_MARK = 'opencode-agents-status:'

export class RequestError extends Error {
  // `status` is the HTTP status, 0 when no response arrived.
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

// Errors cross the engine's hook boundary as plain values, so their status is read, not their class.
export const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : undefined
}

// No status: the stream broke or ended early. 0: no response arrived.
export const isTransient = (error: unknown): boolean => {
  const status = statusOf(error)
  return status === undefined || status === 0 || status === 408 || status >= 500
}

const reasonOf = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string }
    const error = parsed.error
    return (typeof error === 'string' ? error : error?.message) ?? parsed.message ?? body
  } catch {
    return body
  }
}

export async function catalogOf($: EngineInterface, key: string): Promise<Map<string, ModelInfo>> {
  const response = await $.http.fetch(CATALOG, { headers: { Authorization: `Bearer ${key}`, 'User-Agent': USER_AGENT } })
  if (!response.ok) throw new RequestError(`reading the OpenCode Go model list failed: ${response.status} ${reasonOf(response.text)}`, response.status)
  return parseCatalog(response.text)
}

export async function usageOf($: EngineInterface, key: string): Promise<Window[] | null> {
  const response = await $.http.fetch(USAGE, { headers: { Authorization: `Bearer ${key}`, 'User-Agent': USER_AGENT } })
  return response.ok ? parseUsage(response.text) : null
}

// Whether curl can stream for us: 8.3 is the first release with --variable and --expand-header.
export async function curlStreams($: EngineInterface): Promise<boolean> {
  try {
    const ran = await $.process.run(['curl', '--version'], { timeoutMs: 10_000 })
    const match = /^curl (\d+)\.(\d+)/.exec(ran.stdout)
    return ran.exitCode === 0 && match !== null && (Number(match[1]) > 8 || (Number(match[1]) === 8 && Number(match[2]) >= 3))
  } catch {
    return false
  }
}

export type Target = { url: string; key: string; session: string; body: unknown; signal: AbortSignal }

const headersOf = (session: string): Record<string, string> => ({
  'Content-Type': 'application/json',
  Accept: 'text/event-stream',
  'User-Agent': USER_AGENT,
  'x-opencode-session': session,
})

// Streams the parsed events of one request through curl. The body goes to curl on stdin and the key in
// its environment, expanded by curl itself, so neither appears in argv.
export async function* viaCurl($: EngineInterface, target: Target): AsyncGenerator<Record<string, unknown>> {
  const headers = Object.entries(headersOf(target.session)).flatMap(([name, value]) => ['--header', `${name}: ${value}`])
  const child = $.process.spawn({
    argv: [
      'curl',
      '--silent',
      '--show-error',
      '--no-buffer',
      '--fail-with-body',
      '--variable', '%OPENCODE_AGENTS_KEY',
      '--expand-header', 'Authorization: Bearer {{OPENCODE_AGENTS_KEY}}',
      ...headers,
      '--write-out', `%{stderr}${STATUS_MARK}%{http_code}\n`,
      '--data-binary', '@-',
      target.url,
    ],
    env: { OPENCODE_AGENTS_KEY: target.key },
    input: JSON.stringify(target.body),
  })[Symbol.asyncIterator]()

  const events = new EventStream()
  let body = ''
  let stderr = ''
  for (;;) {
    if (target.signal.aborted) {
      // Ending the iteration kills curl.
      await child.return?.({ code: null, signal: 'SIGTERM' })
      return
    }
    const step = await child.next()
    if (step.done) {
      const status = Number(new RegExp(`${STATUS_MARK}(\\d+)`).exec(stderr)?.[1] ?? 0)
      if (step.value.code !== 0 || status >= 400) {
        const detail = status >= 400 ? reasonOf(body.trim()) : stderr.replace(new RegExp(`${STATUS_MARK}\\d+\\n?`), '').trim()
        throw new RequestError(`OpenCode Go answered ${status || 'nothing'}: ${detail.slice(-600)}`, status)
      }
      return
    }
    const { stream, text } = step.value
    if (stream === 'stderr') {
      stderr = (stderr + text).slice(-4000)
      continue
    }
    body = (body + text).slice(-4000)
    yield* events.push(text)
  }
}

// The same request through the engine's own HTTP client, which an organization's network policy sees,
// at the cost of streaming: the whole response arrives at once.
export async function* viaHttp($: EngineInterface, target: Target): AsyncGenerator<Record<string, unknown>> {
  const response = await $.http.fetch(target.url, {
    method: 'POST',
    headers: { ...headersOf(target.session), Authorization: `Bearer ${target.key}` },
    body: JSON.stringify(target.body),
  })
  if (!response.ok) throw new RequestError(`OpenCode Go answered ${response.status}: ${reasonOf(response.text).slice(-600)}`, response.status)
  yield* new EventStream().push(`${response.text}\n\n`)
}
