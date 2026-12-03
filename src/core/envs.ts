import type { EnvRecord } from '../protocol'
import { pluginError } from './errors'
import { joinCommand } from './shell'

/** Envs the plugin created are always editable; any other env is locked until "Allow changes". */
export function canModify(env: EnvRecord): boolean {
  return env.kind === 'plugin' || env.allowChanges
}

/** Env folder names: lowercase letters, digits, `_` and `-`, starting with a letter or digit. */
export function validEnvName(name: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(name)
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f]/

/** A package argument `uv` could read as a flag, or that carries a control character. */
export function unsafePackage(name: string): boolean {
  return name.startsWith('-') || CONTROL.test(name)
}

/** A package name or requirement typed by the user: not empty, not unsafe, no whitespace. */
export function validPackageName(name: string): boolean {
  return name !== '' && !unsafePackage(name) && !/\s/.test(name)
}

/** Said when a package name input is empty, flag-like, or has whitespace/control characters. */
export const BAD_PACKAGE_NAME = 'Package names cannot be empty, start with -, or contain spaces or control characters'
const PYPI_ONLY = 'Only package names from PyPI are supported here.'

/**
 * Trims typed package specs and requires plain PyPI requirements only. A URL, VCS or path spec can
 * run that project's build code (even in a dry-run), so it never passes.
 */
export function cleanRequirements(packages: string[]): string[] {
  const names = packages.map((p) => p.trim())
  // Empty and flag-like names keep their own message; whitespace is a URL or `name @ url` more often than not.
  if (names.length === 0 || names.some((n) => n === '' || unsafePackage(n))) {
    throw pluginError('invalid_name', BAD_PACKAGE_NAME)
  }
  if (!names.every(isPypiRequirement)) throw pluginError('invalid_name', PYPI_ONLY)
  return names
}

const REQ_NAME = '[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?'
const REQ_EXTRAS = '(?:\\[[A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*\\])?'
const REQ_SPEC = '(?:==|>=|<=|~=|!=|<|>)[A-Za-z0-9*+!._-]+'
const PYPI_REQUIREMENT = new RegExp(`^${REQ_NAME}${REQ_EXTRAS}(?:${REQ_SPEC}(?:,${REQ_SPEC})*)?$`)

const ARCHIVE_NAME = /\.(?:whl|zip|tar|tar\.(?:gz|bz2|xz|lz|lzma)|tgz|tbz|txz|tlz|egg)$/i

/**
 * A plain PyPI requirement: a name, optional `[extras]`, optional comma-separated version specifiers
 * (`==`, `>=`, `<=`, `~=`, `!=`, `<`, `>`). A URL, a path, a VCS spec or an `@` direct reference is
 * not one: resolving those can run that project's build code, so nothing silent may take them.
 */
export function isPypiRequirement(spec: string): boolean {
  if (!PYPI_REQUIREMENT.test(spec)) return false
  // uv reads a bare name that ends like an archive as a local file (`x.tar.gz` -> ./x.tar.gz), and would
  // build a planted sdist or wheel from the working directory: so such a name is not a PyPI name here.
  const name = /^[A-Za-z0-9._-]+/.exec(spec)?.[0] ?? ''
  return !ARCHIVE_NAME.test(name)
}

/**
 * A package name or requirement as one comparable name: the leading name only (no extras or version
 * specifiers), lowercase, with `-`, `_` and `.` alike (PEP 503).
 */
export function normalizePackageName(spec: string): string {
  const name = /^\s*([A-Za-z0-9._-]+)/.exec(spec)?.[1] ?? spec.trim()
  return name.toLowerCase().replace(/[-_.]+/g, '-')
}

export type LaunchEnv =
  | { mode: 'sandbox'; env: EnvRecord }
  | { mode: 'env'; env: EnvRecord; warning: 'marimo-only' | null }

/**
 * Which env a notebook launches in: inline deps -> a sandbox on the default env's marimo; else the
 * project's chosen env; else the default env (marimo only, so the notebook's own imports may fail).
 */
export function resolveLaunchEnv(input: {
  hasInlineDeps: boolean
  projectEnvId: string | null
  envs: EnvRecord[]
  defaultEnvId: 'default'
}): LaunchEnv {
  const find = (id: string): EnvRecord => {
    const env = input.envs.find((e) => e.id === id)
    if (!env) throw pluginError('env_missing', `Env "${id}" does not exist`)
    return env
  }
  if (input.hasInlineDeps) return { mode: 'sandbox', env: find(input.defaultEnvId) }
  if (input.projectEnvId !== null) return { mode: 'env', env: find(input.projectEnvId), warning: null }
  return { mode: 'env', env: find(input.defaultEnvId), warning: 'marimo-only' }
}

/**
 * The two commands that build an env: `uv venv`, then marimo and the extra packages into it.
 * Both ignore the focused project's pyproject.toml, uv.toml and .python-version (`--no-project`,
 * `--no-config`). `replace` adds `--clear` so `uv venv` accepts a non-empty folder.
 */
export function createEnvCommands(
  path: string,
  python: string | null,
  packages: string[],
  replace = false
): string[] {
  return [
    joinCommand([
      'uv',
      'venv',
      '--no-project',
      '--no-config',
      ...(replace ? ['--clear'] : []),
      path,
      ...(python ? ['--python', python] : [])
    ]),
    joinCommand(['uv', 'pip', 'install', '--no-config', '-p', path, 'marimo[recommended]', ...packages])
  ]
}
