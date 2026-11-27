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
