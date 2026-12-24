// Env tooling: single owner of read-only `uv pip` commands, embedded Python helper scripts
// (`scan_imports.py`, `check_constraints.py`, `extras.py`), the plugin-owned empty `quietCwd`,
// and package/requirement/version/extra input validation.
import { guessPackage, namespaceHint } from '../core/aliases'
import { breakWarning, parseConstraints, unverifiableWarning, type Constraints } from '../core/constraints'
import { BAD_PACKAGE_NAME, cleanRequirements, isPypiRequirement, validPackageName } from '../core/envs'
import { pluginError, uvFailure } from '../core/errors'
import { parseCheck, parseDryRun, parseOutdated, parsePipList, PREVIEW_TIMEOUT_MS } from '../core/packages'
import { defaultPaths } from '../core/paths'
import { joinCommand } from '../core/shell'
import type { ExtraInfo, ExtraState, InstalledPackage, MissingPackage, OutdatedPackage, PackageChange } from '../protocol'
import type { Deps } from './deps'
import type { RunResult } from './runner'

export { cleanRequirements }

/** Importing every module of a big notebook can take a while. */
export const SCAN_TIMEOUT_MS = 60_000

/** A version as pip prints it: `1.2.3`, `1.0rc1`, `2.0.post1`, `1.0+local`, `1!2.0`. Never a flag, URL or path. */
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+!-]*$/
/** A bare distribution name: no extras, version specifier, URL or path. */
const DIST = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
/** An extra's name as it follows `[` in a requirement. */
const EXTRA = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

const lastLine = (text: string): string => text.trim().split('\n').pop() ?? ''

// --- Security-critical working directory & subprocess runners ---

/**
 * The working directory of every silent, read-only command (`uv pip list/check/freeze`, `--dry-run`
 * installs, the Python helper scripts, and the system opener): a plugin-owned empty folder. uv reads
 * a bare name such as `x.tar` as a file in its cwd and would build a planted sdist; with nothing in
 * the cwd there is none. Created (mode 0700) when missing; refused when something is in it.
 */
export async function quietCwd(deps: Deps): Promise<string> {
  const dir = defaultPaths(deps.home).emptyDir
  await deps.fs.mkdirp(dir, 0o700)
  if ((await deps.fs.listDir(dir)).length > 0) {
    throw pluginError('invalid_path', `${dir} must be empty: remove what is in it`)
  }
  return dir
}

/** Runs a read-only `uv pip <subcommand> --no-config -p <envPath> ...` from `quietCwd`. */
async function runUvPip(
  deps: Deps,
  subcommand: string,
  envPath: string,
  extraArgs: string[] = [],
  opts: { timeoutMs?: number } = {}
): Promise<RunResult> {
  const runOpts = opts.timeoutMs === undefined ? { cwd: await quietCwd(deps) } : { cwd: await quietCwd(deps), timeoutMs: opts.timeoutMs }
  return deps.run.run('uv', ['pip', subcommand, '--no-config', '-p', envPath, ...extraArgs], runOpts)
}

/** Runs a bundled Python helper script under `<pluginDir>/python/` with `-I` and `quietCwd`. */
async function runPythonHelper(
  deps: Deps,
  envPath: string,
  scriptName: string,
  args: string[],
  timeoutMs: number
): Promise<RunResult> {
  const python = `${envPath}/bin/python`
  const script = `${deps.pluginDir.replace(/\/+$/, '')}/python/${scriptName}`
  return deps.run.run(python, ['-I', script, ...args], {
    cwd: await quietCwd(deps),
    timeoutMs
  })
}

// --- Input validation helpers ---

/** A path that reaches a command: never a relative path or one a tool could read as a flag. */
export function assertAbsolutePath(path: string, what: string): void {
  if (!path.startsWith('/')) {
    throw pluginError('invalid_path', `The ${what} must be absolute and cannot start with -`)
  }
}

/** Trims the typed names and refuses an empty list or a name that is empty, flag-like or has whitespace. */
export function cleanPackages(packages: string[]): string[] {
  const names = packages.map((p) => p.trim())
  if (names.length === 0 || !names.every(validPackageName)) {
    throw pluginError('invalid_name', BAD_PACKAGE_NAME)
  }
  return names
}

/** A package name for a command: a plain PyPI name, nothing else. */
export function cleanDist(dist: string): string {
  const name = dist.trim()
  if (!DIST.test(name) || !isPypiRequirement(name)) {
    throw pluginError('invalid_name', 'Give the package name only: letters, digits, ., - and _')
  }
  return name
}

/** An extra's name for `dist[extra]`: letters, digits, `.`, `-` and `_`. */
export function cleanExtra(extra: string): string {
  const name = extra.trim()
  if (!EXTRA.test(name)) {
    throw pluginError('invalid_name', 'An extra name has letters, digits, ., - and _')
  }
  return name
}

/** Validates a package name and exact version for pinning (`pkg==version`). */
export function cleanPin(name: string, version: string): { pkg: string; version: string; spec: string } {
  if (!VERSION.test(version)) {
    throw pluginError('invalid_name', 'A version looks like 1.2.3: letters, digits, ., +, ! and -')
  }
  const [pkg] = cleanRequirements([name])
  const spec = `${pkg}==${version}`
  if (!isPypiRequirement(spec)) {
    throw pluginError('invalid_name', 'Give the package name only: the version goes in its own box.')
  }
  return { pkg, version, spec }
}

/** How to get a release the updates leave out because it would have to be built. */
export const PIN_HINT = 'To install a source-only release, select the package under Installed and use "Pin to version": it is built only after Confirm.'

/** `uv pip check` on the env, used as the closing health check of upgrade/pin/extras plans. */
export function pipCheckCommand(envPath: string): string {
  return joinCommand(['uv', 'pip', 'check', '--no-config', '-p', envPath])
}

// --- Read-only `uv pip` operations ---

/** `uv pip list --format json`: every package installed in the env. */
export async function listInstalled(deps: Deps, envPath: string): Promise<InstalledPackage[]> {
  const r = await runUvPip(deps, 'list', envPath, ['--format', 'json'])
  if (r.code !== 0) throw uvFailure('uv pip list', r)
  return parsePipList(r.stdout)
}

/** `uv pip list --outdated --format json`: packages with a newer release on PyPI. */
export async function listOutdated(deps: Deps, envPath: string): Promise<OutdatedPackage[]> {
  const r = await runUvPip(deps, 'list', envPath, ['--outdated', '--format', 'json'], { timeoutMs: PREVIEW_TIMEOUT_MS })
  if (r.code !== 0) throw uvFailure('uv pip list --outdated', r)
  return parseOutdated(r.stdout)
}

/**
 * `uv pip install --dry-run`: previews what installing or upgrading `requirements` would change.
 * uv prints the dry-run plan on stderr, so both streams are parsed. `--no-build`: to read the metadata of a
 * release published only as source uv runs its build code, which must wait for Confirm even in a dry run. When
 * nothing else fits, this rejects with `needs_build`.
 */
export async function previewInstall(
  deps: Deps,
  envPath: string,
  requirements: string[],
  opts: { upgrade?: boolean } = {}
): Promise<PackageChange[]> {
  const extraArgs = opts.upgrade
    ? ['--dry-run', '--no-build', ...requirements.flatMap((n) => ['--upgrade-package', n]), ...requirements]
    : ['--dry-run', '--no-build', ...requirements]
  const r = await runUvPip(deps, 'install', envPath, extraArgs, { timeoutMs: PREVIEW_TIMEOUT_MS })
  if (r.code !== 0 && /building from source is disabled/.test(r.stderr)) {
    throw pluginError(
      'needs_build',
      `${requirements.join(', ')}: needs a package published only as source, and previewing that would run its build code. ${PIN_HINT}`
    )
  }
  if (r.code !== 0) throw uvFailure('The preview', r)
  return parseDryRun(`${r.stdout}\n${r.stderr}`)
}

/** `uv pip check`: exit 0 is healthy, exit 1 reports incompatibilities, anything else is uv failing. */
export async function checkHealth(deps: Deps, envPath: string): Promise<{ ok: boolean; problems: string[] }> {
  const r = await runUvPip(deps, 'check', envPath)
  if (r.code !== 0 && r.code !== 1) throw uvFailure('uv pip check', r)
  return parseCheck(r.code, `${r.stdout}\n${r.stderr}`)
}

/** `uv pip freeze`: the pinned requirements text of the env (used for undo snapshots). */
export async function freezeEnv(deps: Deps, envPath: string): Promise<string> {
  const r = await runUvPip(deps, 'freeze', envPath)
  if (r.code !== 0) throw uvFailure('uv pip freeze', r)
  return r.stdout
}

// --- Embedded Python helper operations ---

function parseScan(stdout: string): MissingPackage[] {
  let parsed: { missing?: { module: string; locations: { file: string; line: number }[]; optional: boolean }[] }
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw pluginError('scan_failed', 'The import scan printed something that is not JSON')
  }
  if (!parsed || !Array.isArray(parsed.missing)) {
    throw pluginError('scan_failed', 'The import scan printed an unexpected result')
  }
  return parsed.missing.map((m) => {
    const guess = guessPackage(m.module)
    const hint = namespaceHint(m.module)
    return {
      module: m.module,
      guess: guess ?? '',
      ...(hint === undefined ? {} : { hint }),
      pypi:
        guess === undefined
          ? `https://pypi.org/search/?q=${encodeURIComponent(m.module)}`
          : `https://pypi.org/project/${encodeURIComponent(guess)}/`,
      optional: m.optional,
      locations: m.locations
    }
  })
}

/** Runs `python/scan_imports.py` in `envPath` to find imports missing for `notebookPath`. */
export async function scanImports(deps: Deps, envPath: string, notebookPath: string): Promise<MissingPackage[]> {
  const result = await runPythonHelper(deps, envPath, 'scan_imports.py', [notebookPath], SCAN_TIMEOUT_MS)
  if (result.code === 127) {
    throw pluginError('env_missing', `No Python found at ${envPath}/bin/python. Create or check the env first.`)
  }
  if (result.code !== 0) {
    throw pluginError('scan_failed', lastLine(result.stderr) || `The import scan failed (exit ${result.code})`)
  }
  return parseScan(result.stdout)
}

export type ConstraintVerdict = Constraints | { failed: string }

/**
 * Which installed packages' requirements the given `name==version` pairs would break, from
 * `python/check_constraints.py` run with the env's own Python (`uv pip install` ignores them).
 * Never throws on helper/parse failure: a check that cannot run comes back as `{ failed }`.
 */
export async function checkConstraints(deps: Deps, envPath: string, pairs: string[]): Promise<ConstraintVerdict> {
  if (pairs.length === 0) return { conflicts: [], unverifiable: [] }
  const r = await runPythonHelper(deps, envPath, 'check_constraints.py', pairs, PREVIEW_TIMEOUT_MS)
  if (r.code !== 0) {
    return { failed: lastLine(r.stderr) || `exit ${r.code}` }
  }
  try {
    return parseConstraints(r.stdout)
  } catch (e) {
    return { failed: e instanceof Error ? e.message : String(e) }
  }
}

/** The plan warnings a requirements check gives: what it breaks, what it could not check, or that it did not run. */
export function constraintWarnings(verdict: ConstraintVerdict, skipDependent: (dependent: string) => boolean = () => false): string[] {
  if ('failed' in verdict) return [`Could not check the installed packages' requirements: ${verdict.failed}`]
  return [
    ...verdict.conflicts.filter((c) => !skipDependent(c.dependent)).map(breakWarning),
    ...verdict.unverifiable.filter((c) => !skipDependent(c.dependent)).map(unverifiableWarning)
  ]
}

/** Everything of the extra is installed (or it needs nothing): full; nothing of it: empty; else partial. */
export function extraState(installed: number, total: number): ExtraState {
  if (installed >= total) return 'full'
  return installed === 0 ? 'empty' : 'partial'
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0

function readExtra(raw: unknown): ExtraInfo {
  const e = raw as Partial<Record<keyof ExtraInfo, unknown>> | null
  if (
    e === null ||
    typeof e !== 'object' ||
    typeof e.name !== 'string' ||
    !Array.isArray(e.requires) ||
    !e.requires.every((r) => typeof r === 'string') ||
    !isNonNegInt(e.installed) ||
    !isNonNegInt(e.total)
  ) {
    throw new Error('Unexpected output from the extras check')
  }
  return { name: e.name, requires: e.requires as string[], installed: e.installed, total: e.total, state: extraState(e.installed, e.total) }
}

export type ExtrasListing = { dist: string; version: string; extras: ExtraInfo[] } | { dist: string; error: 'not_installed' }

function parseExtras(stdout: string): ExtrasListing {
  const data = JSON.parse(stdout) as { dist?: unknown; version?: unknown; extras?: unknown; error?: unknown } | null
  if (data === null || typeof data !== 'object' || typeof data.dist !== 'string') {
    throw new Error('Unexpected output from the extras check')
  }
  if (data.error === 'not_installed') return { dist: data.dist, error: 'not_installed' }
  if (typeof data.version !== 'string' || !Array.isArray(data.extras)) {
    throw new Error('Unexpected output from the extras check')
  }
  return { dist: data.dist, version: data.version, extras: data.extras.map(readExtra) }
}

/** Runs `python/extras.py` in `envPath` to inspect optional extras of `dist`. */
export async function listExtras(deps: Deps, envPath: string, dist: string): Promise<ExtrasListing> {
  const name = cleanDist(dist)
  const r = await runPythonHelper(deps, envPath, 'extras.py', [name], PREVIEW_TIMEOUT_MS)
  if (r.code !== 0) {
    throw pluginError('pip_failed', `Could not read the extras of ${name}: ${lastLine(r.stderr) || `exit ${r.code}`}`)
  }
  try {
    return parseExtras(r.stdout)
  } catch (e) {
    throw pluginError('pip_failed', `Could not read the extras of ${name}: ${e instanceof Error ? e.message : String(e)}`)
  }
}
