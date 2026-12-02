// A working tree's state as `git status --porcelain` lines and the diff against HEAD, joined by NUL.
export const fingerprintOf = (status: string, diff: string): string => `${status}\0${diff}`

const statusLines = (fingerprint: string): Set<string> => new Set((fingerprint.split('\0')[0] ?? '').split('\n').filter(Boolean))

// What differs between two fingerprints, for the warning a reviewer's report carries; null when nothing does.
export function treeChange(before: string, after: string): string | null {
  if (before === after) return null
  const was = statusLines(before)
  const now = statusLines(after)
  const lines = [...[...now].filter(l => !was.has(l)).map(l => `  now: ${l}`), ...[...was].filter(l => !now.has(l)).map(l => `  was: ${l}`)]
  const detail = lines.length > 0 ? lines.slice(0, 20).join('\n') : '  the content of files that were already changed differs'
  return `Warning: the working tree changed while this read-only agent ran, and it must not modify files. Another agent or a person may have made the change:\n${detail}`
}

// Stands in for auto mode's classifier when `judgeCalls` is off: a local, free refusal of the calls that
// could destroy data, reach outside the project or publish anything. Every other call runs.
// shortcut: patterns match the command text, so an obfuscated command (eval, base64, a script file) slips past; turn judgeCalls on where that matters.
// A pattern that must start where a command does: the line's start or after ; & | ( or $(.
const cmd = (pattern: string): RegExp => new RegExp(String.raw`(^|[;&|(]\s*|\$\(\s*)` + pattern)

const DANGEROUS: readonly [RegExp, string][] = [
  [/\brm\s+(-\S*\s+)*-\S*[rR]\S*\s+(-\S+\s+)*(\/|~|\$HOME|\.\.?|\*)(\/?\*?)?(\s|$|;|&|\|)/, 'recursive delete of /, ~, the project or its parent'],
  [cmd(String.raw`(sudo|su|doas)\b`), 'privilege escalation'],
  [cmd(String.raw`git\s+(\S+\s+)*(push|reset\s+--hard|clean\s+-\S*f\S*|branch\s+-D|filter-branch|filter-repo|stash\s+(drop|clear)|update-ref\s+-d|reflog\s+(delete|expire))\b`), 'a git command that publishes or discards work'],
  [cmd(String.raw`git\s+((checkout|restore)\s+(\S+\s+)*(--\s+)?\.(\s|$)|(checkout|switch)\s+(\S+\s+)*(-f|--force|--discard-changes)\b|worktree\s+remove\s+(\S+\s+)*(-f|--force)\b)`), 'discarding uncommitted changes'],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, 'running a downloaded script'],
  [/\bcurl\b.*\s(-d|--data\S*|-F|--form|-T|--upload-file|-X\s*(POST|PUT|PATCH|DELETE))\b/, 'sending data over the network'],
  [cmd(String.raw`(ssh|scp|sftp|rsync\s+.*\S:|nc|ncat|telnet)\b`), 'a remote connection'],
  [cmd(String.raw`((npm|pnpm|yarn|cargo|twine|gem)\s+publish|gh\s+(pr\s+merge|release|repo\s+(delete|edit|create)))\b`), 'publishing'],
  [cmd(String.raw`((mkfs\S*|fdisk|diskutil\s+erase\S*|shutdown|reboot|halt|launchctl|crontab)\b|dd\s+.*\bof=)`), 'a system-level command'],
  [/\bchmod\s+-R|\bchown\s+-R|\bkill\s+-9\s+-1\b|\bkillall\b/, 'a sweeping permission or process change'],
  [/(>|\btee\b|\bcp\b|\bmv\b)[^|;&]*(~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/\.(ssh|aws|gnupg|claude|config|zshrc|bashrc|profile)|>\s*\/(etc|usr|bin|System)\//, 'writing to system or credential files'],
  [/\b(security\s+find-\S*password|printenv|env)\s*($|\||>)|\bcat\s+\S*\.(env|pem|key)\b/, 'reading secrets'],
]

const PATH_KEYS = ['file_path', 'notebook_path'] as const

export function dangerOf(tool: string, input: Readonly<Record<string, unknown>>, cwd: string): string | null {
  if (tool === 'Bash') {
    const command = typeof input.command === 'string' ? input.command : ''
    const hit = DANGEROUS.find(([pattern]) => pattern.test(command))
    return hit ? `Refused by opencode-agents (judgeCalls is off): ${hit[1]}. Do it another way, or report that the lead engineer must run it.` : null
  }
  const path = PATH_KEYS.map(k => input[k]).find(v => typeof v === 'string') as string | undefined
  if (path === undefined) return null
  const inside = path.startsWith(`${cwd.replace(/\/$/, '')}/`) && !/(^|\/)\.\.(\/|$)/.test(path)
  return inside ? null : `Refused by opencode-agents (judgeCalls is off): ${path} is outside the project (${cwd}).`
}
