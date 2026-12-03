// Package versions as uv prints them (PEP 440 shapes): enough ordering to say "older" and "newer".
import type { NotebookInfo } from '../protocol'

/** Where a suffix sorts among its release: development and pre-releases before it, post and local after. */
const PRE_RANK: Record<string, number> = { dev: 0, a: 1, alpha: 1, b: 2, beta: 2, c: 3, rc: 3, pre: 3, preview: 3 }
const RELEASE = 50
const POST = 100

interface Parsed {
  epoch: number
  release: number[]
  /** `[rank, number]`: a pre-release of the release, `[POST, 0]` after it, `[RELEASE, 0]` the release itself. */
  tail: [number, number]
}

function parse(version: string): Parsed {
  const text = version.trim().toLowerCase().replace(/^v/, '')
  const epoch = /^(\d+)!/.exec(text)
  const rest = epoch ? text.slice(epoch[0].length) : text
  const release = /^\d+(?:\.\d+)*/.exec(rest)?.[0] ?? '0'
  const suffix = rest.slice(release.length).replace(/^[._-]/, '')
  let tail: [number, number] = [RELEASE, 0]
  const pre = /^(dev|alpha|beta|preview|pre|rc|a|b|c)[._-]?(\d*)/.exec(suffix)
  if (pre) tail = [PRE_RANK[pre[1]], pre[2] === '' ? 0 : Number(pre[2])]
  else if (suffix !== '') tail = [POST, 0]
  return { epoch: epoch ? Number(epoch[1]) : 0, release: release.split('.').map(Number), tail }
}

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0)

/** -1, 0 or 1. Numeric dot parts (`1.10` > `1.9`, `1.0` = `1.0.0`); a pre-release sorts before its release. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const x = parse(a)
  const y = parse(b)
  if (x.epoch !== y.epoch) return sign(x.epoch - y.epoch)
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0)
    if (d !== 0) return sign(d)
  }
  if (x.tail[0] !== y.tail[0]) return x.tail[0] < y.tail[0] ? -1 : 1
  return sign(x.tail[1] - y.tail[1])
}

/** The notebooks made with a marimo older than `envMarimo`; one with no recorded version counts as older. */
export function notebooksOlderThan(notebooks: NotebookInfo[], envMarimo: string): NotebookInfo[] {
  return notebooks.filter((n) => n.generatedWith === null || compareVersions(n.generatedWith, envMarimo) < 0)
}
