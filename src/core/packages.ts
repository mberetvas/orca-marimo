// Parsers for what `uv pip` prints. Handlers run the commands; these only read the text.
import { pluginError } from './errors'
import type { InstalledPackage, OutdatedPackage, PackageChange } from '../protocol'

/** A dry-run or metadata query resolves against PyPI / installed dists, which can take a while. */
export const PREVIEW_TIMEOUT_MS = 90_000

/** `uv pip list --format json`: a list of `{ name, version }` (other keys are dropped). */
export function parsePipList(json: string): InstalledPackage[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw pluginError('pip_failed', 'The pip list output is not JSON')
  }
  const list = Array.isArray(parsed) ? (parsed as unknown[]) : null
  const ok = (p: unknown): p is InstalledPackage =>
    typeof p === 'object' &&
    p !== null &&
    typeof (p as InstalledPackage).name === 'string' &&
    typeof (p as InstalledPackage).version === 'string'
  if (list === null || !list.every(ok)) {
    throw pluginError('pip_failed', 'The pip list output is not a list of packages')
  }
  return list.map((p) => ({ name: p.name, version: p.version }))
}

/** `uv pip list --outdated --format json`: `{ name, version, latest_version }` rows (other keys are dropped). */
export function parseOutdated(json: string): OutdatedPackage[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    throw pluginError('pip_failed', 'The outdated packages output is not JSON')
  }
  const text = (v: unknown): v is string => typeof v === 'string'
  const ok = (p: unknown): p is { name: string; version: string; latest_version: string } =>
    typeof p === 'object' &&
    p !== null &&
    text((p as { name?: unknown }).name) &&
    text((p as { version?: unknown }).version) &&
    text((p as { latest_version?: unknown }).latest_version)
  if (!Array.isArray(parsed) || !parsed.every(ok)) {
    throw pluginError('pip_failed', 'The outdated packages output is not a list of packages')
  }
  return parsed.map((p) => ({ name: p.name, version: p.version, latest: p.latest_version }))
}

/** `+ name 1.2`, `~ name 1.0 -> 1.2` or `- name 1.0`. */
export function changeLine(c: PackageChange): string {
  if (c.from === null) return `+ ${c.name} ${c.to}`
  if (c.to === null) return `- ${c.name} ${c.from}`
  return `~ ${c.name} ${c.from} -> ${c.to}`
}

/**
 * `uv pip install --dry-run`: the ` - name==v` and ` + name==v` lines. A `-` and a `+` for one
 * name is one change (an upgrade, downgrade or swap); changes keep the order of first appearance.
 * A package from a wheel, path or URL carries a ` (from <url>)` suffix, which is not kept.
 */
export function parseDryRun(text: string): PackageChange[] {
  const changes = new Map<string, PackageChange>()
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([-+])\s+(\S+?)==(\S+)(?:\s+\(from .*\))?\s*$/.exec(line)
    if (!m) continue
    const change = changes.get(m[2]) ?? { name: m[2], from: null, to: null }
    if (m[1] === '-') change.from = m[3]
    else change.to = m[3]
    changes.set(m[2], change)
  }
  return [...changes.values()]
}

/** uv's own status lines, which are not problems. */
const STATUS_LINE = /^(Using (CPython|Python)\b|Checked \d+ packages?\b|Found \d+ incompatibilit)/

/** `uv pip check`: exit 0 is fine; otherwise each line that is not a status line is one problem. */
export function parseCheck(code: number, text: string): { ok: boolean; problems: string[] } {
  if (code === 0) return { ok: true, problems: [] }
  const problems = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !STATUS_LINE.test(l))
  return { ok: false, problems: problems.length > 0 ? problems : [`pip check failed (exit ${code})`] }
}
