/** Where the `orca` CLI may live. The worker's PATH does not include it, so look in known places. */
export function orcaBinCandidates(env: string | undefined, execPath: string, home: string): string[] {
  const tail = 'Contents/Resources/bin/orca'
  const out: string[] = []
  if (env) out.push(env)
  const appEnd = execPath.indexOf('.app/')
  if (appEnd !== -1) out.push(`${execPath.slice(0, appEnd + '.app/'.length)}${tail}`)
  out.push(
    `/Applications/Orca.app/${tail}`,
    `${home}/Applications/Orca.app/${tail}`,
    `${home}/my-apps/Orca.app/${tail}`
  )
  return [...new Set(out)]
}

/** The first candidate that exists, in order; null if none. */
export async function pickOrcaBin(
  candidates: string[],
  exists: (p: string) => Promise<boolean>
): Promise<string | null> {
  for (const c of candidates) {
    if (await exists(c)) return c
  }
  return null
}

export function resolveOrcaBin(opts: {
  exists: (p: string) => Promise<boolean>
  env: string | undefined
  execPath: string
  home: string
}): Promise<string | null> {
  return pickOrcaBin(orcaBinCandidates(opts.env, opts.execPath, opts.home), opts.exists)
}

/** Cache the first non-null answer; a null answer is retried next time. */
export function cacheHit<T>(fn: () => Promise<T | null>): () => Promise<T | null> {
  let hit: T | null = null
  return async () => {
    if (hit !== null) return hit
    hit = await fn()
    return hit
  }
}
