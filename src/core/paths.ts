/** Expand a leading `~` (alone or followed by `/`) with `home`. Other paths are unchanged. */
export function expandHome(p: string, home: string): string {
  if (p === '~') return home
  if (p.startsWith('~/')) return `${home}/${p.slice(2)}`
  return p
}

export function defaultPaths(home: string): {
  envRoot: string
  defaultEnv: string
  runDir: string
  /** An empty folder the plugin owns: the cwd of silent read-only commands. */
  emptyDir: string
  /** Undo snapshots written for "Undo last update" plans. */
  snapshotDir: string
  /** One small file per running plan: how each of its commands ended. */
  resultDir: string
  library: string
} {
  const envRoot = `${home}/.orca-marimo/envs`
  return {
    envRoot,
    defaultEnv: `${envRoot}/default`,
    runDir: `${home}/.orca-marimo/run`,
    emptyDir: `${home}/.orca-marimo/empty`,
    snapshotDir: `${home}/.orca-marimo/snapshots`,
    resultDir: `${home}/.orca-marimo/results`,
    library: `${home}/Orca Marimo/notebooks`
  }
}

/** True when `path` is `root` or lies under it (a plain prefix of the same name does not count). */
export function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`)
}
