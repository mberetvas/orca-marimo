import type { CheckRow, EnvRecord } from '../protocol'
import type { Deps } from '../worker/deps'
import type { RunResult } from '../worker/runner'

const UV_INSTALL = 'curl -LsSf https://astral.sh/uv/install.sh | sh'
const NO_ENV = 'Create the default env in the Envs tab'
const NO_ORCA = 'Orca CLI not found; tabs open through a terminal instead'
const SKILLS = ['marimo-notebook', 'marimo-pair'] as const

/** The most folders one skill search touches (listings and probes together); it is a fixed-depth glob, never a walk. */
const MAX_TOUCHES = 1000
const MAX_LISTED = 300

/**
 * Where a Claude skill is installed, as the text after "Installed" (empty for the plain user folder), or
 * null when it is nowhere. Searched in order, stopping at the first hit: `~/.claude/skills/<n>`, a claude.ai
 * sync `~/.claude/skills/synced/<uuid>/<n>`, a plugin `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/skills/<n>`,
 * and the focused workspace's `.claude/skills/<n>`. Each `<...>` level is one directory listing.
 */
export async function findSkill(deps: Deps, name: string, workspacePath: string | null): Promise<string | null> {
  const claude = `${deps.home}/.claude`
  let touched = 0
  const spent = () => touched >= MAX_TOUCHES
  const has = (path: string) => {
    touched++
    return deps.fs.exists(path)
  }
  /** The entries of a folder (sorted, at most `MAX_LISTED`); a folder that is absent or unreadable is empty. */
  const names = async (dir: string, newestFirst = false): Promise<string[]> => {
    if (spent()) return []
    touched++
    try {
      const list = (await deps.fs.listDir(dir)).map((e) => e.name)
      list.sort((a, b) => (newestFirst ? b.localeCompare(a, undefined, { numeric: true }) : a.localeCompare(b)))
      return list.slice(0, MAX_LISTED)
    } catch {
      return []
    }
  }

  if (await has(`${claude}/skills/${name}`)) return ''

  const synced = `${claude}/skills/synced`
  for (const uuid of await names(synced)) {
    if (spent()) break
    if (await has(`${synced}/${uuid}/${name}`)) return ' (claude.ai sync)'
  }

  const cache = `${claude}/plugins/cache`
  for (const market of await names(cache)) {
    for (const plugin of await names(`${cache}/${market}`)) {
      for (const version of await names(`${cache}/${market}/${plugin}`, true)) {
        if (spent()) break
        if (await has(`${cache}/${market}/${plugin}/${version}/skills/${name}`)) return ` (plugin ${plugin})`
      }
    }
  }

  if (workspacePath && (await has(`${workspacePath.replace(/\/+$/, '')}/.claude/skills/${name}`))) return ' (project)'
  return null
}

/** The version number in `uv 0.11.23 (abc 2026-01-01)` or `0.25.2`; else the first output line. */
export function versionOf(stdout: string): string {
  const line = stdout.trim().split('\n')[0] ?? ''
  return line.match(/\d+\.\d+(?:\.\d+)?\S*/)?.[0] ?? line
}

const found = (r: RunResult) => r.code === 0

/**
 * The availability checklist, in fixed order. Never runs `which`: each tool is probed by running
 * it (the worker's PATH differs from the user's shell). A deleted env shows as `missing`. `workspacePath`
 * is the focused workspace, whose `.claude/skills` is searched last for the skills.
 */
export async function checkAvailability(
  deps: Deps,
  env: EnvRecord | null,
  workspacePath: string | null = null
): Promise<CheckRow[]> {
  const inEnv = (bin: string, args: string[]): Promise<RunResult> | null =>
    env ? deps.run.run(`${env.path}/bin/${bin}`, args) : null
  // A failing lookup is the same as "not found": it becomes the warn row, never a failed checklist.
  const orcaRun = Promise.resolve()
    .then(() => deps.orcaBin())
    .catch(() => null)
    .then((bin) => (bin ? deps.run.run(bin, ['--version']) : null))

  const [uv, cli, lib, orcaResult, ...skills] = await Promise.all([
    deps.run.run('uv', ['--version']),
    inEnv('marimo', ['--version']),
    inEnv('python', ['-c', 'import marimo']),
    orcaRun,
    ...SKILLS.map((name) => findSkill(deps, name, workspacePath))
  ])

  const rows: CheckRow[] = [
    found(uv)
      ? { id: 'uv', label: 'uv', state: 'ok', detail: versionOf(uv.stdout) }
      : { id: 'uv', label: 'uv', state: 'missing', detail: 'Not found', fix: UV_INSTALL }
  ]

  rows.push(
    cli && found(cli)
      ? { id: 'marimo-cli', label: 'marimo CLI', state: 'ok', detail: versionOf(cli.stdout) }
      : { id: 'marimo-cli', label: 'marimo CLI', state: 'missing', detail: 'Not found', fix: NO_ENV }
  )
  rows.push(
    lib && found(lib)
      ? { id: 'marimo-lib', label: 'marimo library', state: 'ok', detail: 'Importable' }
      : {
          id: 'marimo-lib',
          label: 'marimo library',
          state: 'missing',
          detail: lib && lib.code !== 127 ? 'Not installed in the env' : 'Not found',
          fix: lib && lib.code !== 127 ? 'Install marimo into the env in the Envs tab' : NO_ENV
        }
  )

  SKILLS.forEach((name, i) =>
    rows.push(
      skills[i] !== null
        ? { id: `skill-${name}`, label: `${name} skill`, state: 'ok', detail: `Installed${skills[i]}` }
        : {
            id: `skill-${name}`,
            label: `${name} skill`,
            state: 'missing',
            detail: 'Not installed',
            fix: `Install the ${name} skill into ~/.claude/skills`
          }
    )
  )

  rows.push(
    orcaResult && found(orcaResult)
      ? { id: 'orca-cli', label: 'Orca CLI', state: 'ok', detail: versionOf(orcaResult.stdout) }
      : { id: 'orca-cli', label: 'Orca CLI', state: 'warn', detail: 'Not found', fix: NO_ORCA }
  )
  return rows
}
