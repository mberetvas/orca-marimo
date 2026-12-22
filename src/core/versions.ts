// Package versions as uv prints them (PEP 440 shapes): enough ordering to say "older" and "newer".
import type { NotebookInfo } from '../protocol'

/** Where a suffix sorts among its release: development and pre-releases before it, post and local after. */
const PRE_RANK: Record<string, number> = { a: 1, alpha: 1, b: 2, beta: 2, c: 3, rc: 3, pre: 3, preview: 3 }
const DEV_ONLY = -1 // `1.0.dev1` sorts before `1.0a1`
const RELEASE = 50
const NO_POST = -1
const NO_DEV = Infinity
/** A pre-release, a post release, a dev release: the same spellings as python/check_constraints.py. */
const SUFFIX =
  /^(?:[._-]?(alpha|beta|preview|pre|rc|a|b|c)[._-]?(\d*))?([._-]?(?:post|rev|r)[._-]?(\d*)|-(\d+))?([._-]?dev[._-]?(\d*))?/

interface Parsed {
  epoch: number
  release: number[]
  /** `[pre rank, pre number, post, dev]`: orders the suffixes of one release; a missing number is 0. */
  tail: [number, number, number, number]
  /** Has a `+local` part, which sorts just after the same version without it. */
  local: boolean
}

function parse(version: string): Parsed {
  const [text, local] = version.trim().toLowerCase().replace(/^v/, '').split('+')
  const epoch = /^(\d+)!/.exec(text)
  const rest = epoch ? text.slice(epoch[0].length) : text
  const release = /^\d+(?:\.\d+)*/.exec(rest)?.[0] ?? '0'
  const suffix = rest.slice(release.length)
  const [matched, pre, preN, postPart, postN, postBare, devPart, devN] = SUFFIX.exec(suffix)!
  // A suffix that is none of these sorts after its release.
  const unknown = matched === '' && suffix !== ''
  const post = postPart ? Number(postN ?? postBare) : unknown ? 0 : NO_POST
  const dev = devPart ? Number(devN) : NO_DEV
  let rank = RELEASE
  if (pre) rank = PRE_RANK[pre]
  else if (post === NO_POST && dev !== NO_DEV) rank = DEV_ONLY
  return {
    epoch: epoch ? Number(epoch[1]) : 0,
    release: release.split('.').map(Number),
    tail: [rank, pre ? Number(preN) : 0, post, dev],
    local: local !== undefined
  }
}

const sign = (n: number): -1 | 0 | 1 => (n < 0 ? -1 : n > 0 ? 1 : 0)

/** -1, 0 or 1, in PEP 440 order. Numeric dot parts (`1.10` > `1.9`, `1.0` = `1.0.0`), then pre, post and dev. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const x = parse(a)
  const y = parse(b)
  if (x.epoch !== y.epoch) return sign(x.epoch - y.epoch)
  for (let i = 0; i < Math.max(x.release.length, y.release.length); i++) {
    const d = (x.release[i] ?? 0) - (y.release[i] ?? 0)
    if (d !== 0) return sign(d)
  }
  for (let i = 0; i < x.tail.length; i++) {
    if (x.tail[i] !== y.tail[i]) return x.tail[i] < y.tail[i] ? -1 : 1
  }
  return sign(Number(x.local) - Number(y.local))
}

/** The notebooks made with a marimo older than `envMarimo`; one with no recorded version counts as older. */
export function notebooksOlderThan(notebooks: NotebookInfo[], envMarimo: string): NotebookInfo[] {
  return notebooks.filter((n) => n.generatedWith === null || compareVersions(n.generatedWith, envMarimo) < 0)
}
