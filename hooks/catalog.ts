export type Api = 'chat' | 'responses'

export type ModelInfo = {
  api: Api
  baseUrl: string
  efforts: readonly string[]
  images: boolean
  pdf: boolean
  context: number
}

type Json = Record<string, unknown>

// OpenCode Go's `/models` answer: each model names the API it is served by and that API's base URL.
export function parseCatalog(text: string): Map<string, ModelInfo> {
  const models = new Map<string, ModelInfo>()
  for (const entry of ((JSON.parse(text) as Json).data as Json[] | undefined) ?? []) {
    const api = (entry.api ?? {}) as Json
    const served = (api['chat-completions'] ?? api.responses) as Json | undefined
    if (!served || typeof served.base_url !== 'string') continue
    const capabilities = (entry.capabilities ?? {}) as Json
    const reasoning = (capabilities.reasoning ?? {}) as Json
    const input = (((entry.modalities ?? {}) as Json).input as string[] | undefined) ?? []
    models.set(String(entry.id), {
      api: api['chat-completions'] ? 'chat' : 'responses',
      baseUrl: served.base_url.replace(/\/+$/, ''),
      efforts: Array.isArray(reasoning.effort) ? (reasoning.effort as string[]) : [],
      images: input.some(kind => kind.startsWith('image/')),
      pdf: input.includes('application/pdf'),
      context: Number(((entry.limit ?? {}) as Json).context ?? 0) || 200_000,
    })
  }
  return models
}

const isOpencode = (url: string): boolean => {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' && (hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai'))
  } catch {
    return false
  }
}

export function checkModel(models: ReadonlyMap<string, ModelInfo>, model: string, effort: string): ModelInfo {
  const info = models.get(model)
  if (!info) throw new Error(`OpenCode Go has no model "${model}"; set another in claude plugin configure opencode-agents`)
  // The key and the conversation go to this URL, so it must be OpenCode's own, whatever the list says.
  if (!isOpencode(info.baseUrl)) throw new Error(`OpenCode Go lists ${model} at ${info.baseUrl}, which is not an opencode.ai address; refusing to send it the key`)
  if (info.efforts.length > 0 && !info.efforts.includes(effort)) {
    throw new Error(`${model} does not take effort "${effort}"; it takes ${info.efforts.join(', ')}`)
  }
  return info
}

export type Window = { name: string; status: string; percent: number; resetsAt: string }

const WINDOWS: readonly [string, string][] = [
  ['rolling', '5-hour'],
  ['weekly', 'weekly'],
  ['monthly', 'monthly'],
]

export function parseUsage(text: string): Window[] {
  const usage = ((JSON.parse(text) as Json).usage ?? {}) as Json
  return WINDOWS.flatMap(([key, name]) => {
    const w = usage[key] as Json | undefined
    return w ? [{ name, status: String(w.status), percent: Number(w.percent), resetsAt: String(w.resetsAt) }] : []
  })
}

export const usageLine = (windows: readonly Window[]): string =>
  `OpenCode Go ${windows.map(w => `${w.name === '5-hour' ? '5h' : w.name === 'weekly' ? 'wk' : 'mo'} ${w.percent}%`).join(' · ')}`

export function limitReached(windows: readonly Window[]): string | null {
  const hit = windows.find(w => w.status !== 'ok')
  return hit ? `the OpenCode Go ${hit.name} limit is reached (${hit.percent}% used); it resets at ${hit.resetsAt}` : null
}
