// Env store: single owner of env records, project-env choices, env access guards,
// removal/forget safety checks, and the undo snapshot lifecycle (storage + snapshot files).
// The default env is virtual: it is always listed, even before it exists on disk, and is
// only stored once its create plan has run.
import type { JsonValue } from 'orca/worker'
import { canModify } from '../core/envs'
import { pluginError } from '../core/errors'
import { defaultPaths, expandHome } from '../core/paths'
import type { CommandPlan, EnvRecord, VenvSuggestion } from '../protocol'
import type { Deps } from './deps'
import { isEnvInUse } from './runtime-manager'
import { freezeEnv } from './uv-env'

const KEY = 'envs'
const PROJECT_KEY = 'projectEnvs'
/** Choices for one workspace (its own `.venv`), which win over the project's. */
const WORKSPACE_KEY = 'workspaceEnvs'
const snapshotKey = (envId: string) => `snapshot:${envId}`

/**
 * The env as it was before an upgrade: the `uv pip freeze` text and when it was taken. The newest two are
 * kept: an upgrade may fail in its terminal unnoticed, and its snapshot must not cost the one before it.
 */
export interface Snapshot {
  at: number
  freeze: string
}

/** The virtual default env record used before its create plan has run. */
export function defaultEnvRecord(root: string): EnvRecord {
  return {
    id: 'default',
    name: 'default',
    path: `${root}/default`,
    kind: 'plugin',
    allowChanges: false
  }
}

/** Where the plugin creates envs: the `envRoot` setting, else `~/.orca-marimo/envs`. Must be absolute. */
export async function envRoot(deps: Deps): Promise<string> {
  const setting = await deps.orca.settings.get('envRoot')
  if (typeof setting !== 'string' || setting.trim() === '') return defaultPaths(deps.home).envRoot
  const root = expandHome(setting.trim(), deps.home).replace(/\/+$/, '')
  // The path reaches uv and shell commands: never a relative path or one read as a flag.
  if (!root.startsWith('/')) {
    throw pluginError('invalid_path', `The environment folder must be an absolute path (it is "${setting.trim()}"). Fix the setting.`)
  }
  return root
}

export async function storedEnvs(deps: Deps): Promise<EnvRecord[]> {
  const value = await deps.orca.storage.get(KEY)
  return Array.isArray(value) ? (value as unknown as EnvRecord[]) : []
}

/** Adds the record, or replaces the stored one with the same id (keeping its place). */
export async function upsertEnv(deps: Deps, record: EnvRecord): Promise<void> {
  const all = await storedEnvs(deps)
  const at = all.findIndex((e) => e.id === record.id)
  if (at === -1) all.push(record)
  else all[at] = record
  await deps.orca.storage.set(KEY, all as unknown as JsonValue)
}

/** Every env, the default first (the virtual one until its create plan has run, else the stored one). */
export async function listEnvs(deps: Deps): Promise<EnvRecord[]> {
  const stored = await storedEnvs(deps)
  if (stored.some((e) => e.id === 'default')) {
    return [...stored.filter((e) => e.id === 'default'), ...stored.filter((e) => e.id !== 'default')]
  }
  const root = await envRoot(deps)
  return [defaultEnvRecord(root), ...stored]
}

export async function findEnv(deps: Deps, id: string): Promise<EnvRecord | null> {
  return (await listEnvs(deps)).find((e) => e.id === id) ?? null
}

// --- Env access guards ---

/** The env record (stored or virtual default), or `env_missing`. */
export async function knownEnv(deps: Deps, envId: string): Promise<EnvRecord> {
  const env = await findEnv(deps, envId)
  if (!env) throw pluginError('env_missing', `Env "${envId}" does not exist`)
  return env
}

/** An env `uv pip` can read: it exists in the records and its Python is on disk. */
export async function readableEnv(deps: Deps, envId: string): Promise<EnvRecord> {
  const env = await knownEnv(deps, envId)
  if (!(await deps.fs.exists(`${env.path}/bin/python`))) {
    throw pluginError('env_missing', `Env "${env.name}" has no Python yet. Create it in the Envs tab.`)
  }
  return env
}

/** An env a plan may change: it exists in the records and is not locked. */
export async function modifiableEnv(deps: Deps, envId: string): Promise<EnvRecord> {
  const env = await knownEnv(deps, envId)
  if (!canModify(env)) {
    throw pluginError('env_locked', `Env "${env.name}" is locked: switch on Allow changes first`)
  }
  return env
}

/**
 * Looks up a stored record by id before creating/replacing it; refuses with `env_locked` if a locked
 * record already holds that id. Returns the stored record when one exists, else null.
 */
export async function assertUnlockedStoredEnv(deps: Deps, envId: string): Promise<EnvRecord | null> {
  const existing = (await storedEnvs(deps)).find((e) => e.id === envId) ?? null
  if (existing && !canModify(existing)) {
    throw pluginError('env_locked', `Env "${existing.name}" is locked: switch on Allow changes first`)
  }
  return existing
}

async function choices(deps: Deps, key: string): Promise<Record<string, JsonValue>> {
  const raw = await deps.orca.storage.get(key)
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {}
}

async function choiceOf(deps: Deps, key: string, of: string | null | undefined): Promise<string | null> {
  if (!of) return null
  const id = (await choices(deps, key))[of]
  return typeof id === 'string' ? id : null
}

async function choose(deps: Deps, key: string, of: string, envId: string | null): Promise<void> {
  const map = await choices(deps, key)
  if (envId === null) delete map[of]
  else map[of] = envId
  await deps.orca.storage.set(key, map)
}

export const projectEnvId = (deps: Deps, projectId: string | null | undefined) => choiceOf(deps, PROJECT_KEY, projectId)
export const workspaceEnvId = (deps: Deps, workspaceId: string | null | undefined) => choiceOf(deps, WORKSPACE_KEY, workspaceId)

/** Sets the project's env; `null` clears it. */
export const setProjectEnv = (deps: Deps, projectId: string, envId: string | null) => choose(deps, PROJECT_KEY, projectId, envId)
/** Sets the env of one workspace, which wins over its project's; `null` clears it. */
export const setWorkspaceEnv = (deps: Deps, workspaceId: string, envId: string | null) => choose(deps, WORKSPACE_KEY, workspaceId, envId)

/** The env chosen for a workspace: its own choice, else its project's, else null (the default env). */
export async function chosenEnvId(deps: Deps, ws: { id: string; projectId?: string | null } | null): Promise<string | null> {
  return (await workspaceEnvId(deps, ws?.id)) ?? (await projectEnvId(deps, ws?.projectId))
}

/** Records the venv at `root` as a locked existing env; the stored record when it is already known. */
export async function registerExisting(deps: Deps, root: string): Promise<EnvRecord> {
  if (!(await deps.fs.exists(`${root}/bin/marimo`))) {
    throw pluginError('env_missing', `No marimo found at ${root}/bin/marimo`)
  }
  const known = (await storedEnvs(deps)).find((e) => e.path === root)
  if (known) return known
  const env: EnvRecord = {
    id: `existing:${deps.randomToken().slice(0, 8)}`,
    name: nameOf(root),
    path: root,
    kind: 'existing',
    allowChanges: false
  }
  await upsertEnv(deps, env)
  return env
}

/** `/home/u/work/.venv` -> `work/.venv`; `/home/u/envs/data` -> `data`. */
function nameOf(path: string): string {
  const parts = path.split('/').filter(Boolean)
  const last = parts[parts.length - 1] ?? path
  const hidden = last.startsWith('.') || last === 'venv' || last === 'env'
  return hidden && parts.length > 1 ? `${parts[parts.length - 2]}/${last}` : last
}

/**
 * The `.venv` of a workspace, when it is not what its notebooks use already. Files are only looked for: nothing
 * in the folder runs before the person picks it.
 */
export async function suggestVenv(deps: Deps, ws: { id: string; projectId?: string | null; path: string }): Promise<VenvSuggestion | null> {
  const path = `${ws.path.replace(/\/+$/, '')}/.venv`
  if (!(await deps.fs.exists(`${path}/bin/python`))) return null
  const chosen = await chosenEnvId(deps, ws)
  if (chosen !== null && (await findEnv(deps, chosen))?.path === path) return null
  return { workspaceId: ws.id, path, hasMarimo: await deps.fs.exists(`${path}/bin/marimo`) }
}

// --- Undo snapshot lifecycle ---

const undoFileName = (envId: string, at: number) => `${envId}-${at}.txt`
const isUndoFileFor = (envId: string, name: string) =>
  name.startsWith(`${envId}-`) && /^\d+\.txt$/.test(name.slice(envId.length + 1))

function asSnapshot(v: JsonValue | undefined): Snapshot | null {
  if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.at === 'number' && typeof v.freeze === 'string') {
    return { at: v.at, freeze: v.freeze }
  }
  return null
}

/** The env's undo snapshots, newest first. Stored as the newest one, with the one before it under `previous`. */
async function loadSnapshots(deps: Deps, envId: string): Promise<Snapshot[]> {
  const v = await deps.orca.storage.get(snapshotKey(envId))
  const newest = asSnapshot(v)
  if (newest === null) return []
  const previous = asSnapshot((v as { previous?: JsonValue }).previous)
  return previous === null ? [newest] : [newest, previous]
}

async function storeSnapshots(deps: Deps, envId: string, newest: Snapshot, previous: Snapshot | undefined): Promise<void> {
  const value = previous === undefined ? newest : { ...newest, previous }
  await deps.orca.storage.set(snapshotKey(envId), value as unknown as JsonValue)
}

export async function loadSnapshot(deps: Deps, envId: string): Promise<Snapshot | null> {
  return (await loadSnapshots(deps, envId))[0] ?? null
}

const freezeLines = (freeze: string) => freeze.split('\n').map((l) => l.trim()).filter((l) => l !== '')

/** Whether installing `snapshot` would change an env whose freeze is `current` (added packages stay either way). */
function restores(snapshot: Snapshot, current: string): boolean {
  const have = new Set(freezeLines(current))
  return freezeLines(snapshot.freeze).some((l) => !have.has(l))
}

/**
 * `uv pip freeze` of the env: the "Undo last update" point. Every upgrade takes it first and refuses
 * to run when it fails (an undo must never be missing without a word); it is stored only after the
 * terminal opened, so a failed terminal does not cost the previous undo point.
 */
export async function captureSnapshot(deps: Deps, envId: string | undefined): Promise<{ envId: string; snapshot: Snapshot }> {
  const env = envId === undefined ? null : await findEnv(deps, envId)
  if (!env) throw pluginError('env_missing', 'This update has no env to take an undo snapshot of.')
  let freeze: string
  try {
    freeze = await freezeEnv(deps, env.path)
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'pip_failed') {
      throw pluginError('pip_failed', `Nothing was run: the undo snapshot failed. ${(e as Error).message}`)
    }
    throw e
  }
  return { envId: env.id, snapshot: { at: deps.now(), freeze } }
}

/**
 * Stores `snapshot` as the newest undo point. The one it replaces is kept behind it only when installing it
 * would change the env as it is now; otherwise (the last upgrade failed, or changed no version) the older
 * one stays.
 */
export async function saveSnapshot(deps: Deps, envId: string, snapshot: Snapshot): Promise<void> {
  const [newest, previous] = await loadSnapshots(deps, envId)
  const kept = newest !== undefined && restores(newest, snapshot.freeze) ? newest : previous
  await storeSnapshots(deps, envId, snapshot, kept)
}

/** After an undo to the older snapshot: forgets the newer one, so a further undo cannot redo that update. */
async function dropNewestSnapshot(deps: Deps, envId: string, at: number): Promise<void> {
  const [newest, previous] = await loadSnapshots(deps, envId)
  if (newest?.at === at && previous !== undefined) await storeSnapshots(deps, envId, previous, undefined)
}

/**
 * The snapshot an undo goes back to: the newest one that would change the env, else the newest. `drops` is the
 * `at` of a newer snapshot it passed over.
 */
async function undoTarget(deps: Deps, env: EnvRecord): Promise<{ snapshot: Snapshot; drops?: number }> {
  const [newest, previous] = await loadSnapshots(deps, env.id)
  if (newest === undefined) throw pluginError('no_snapshot', `There is no update to undo in ${env.name}.`)
  if (previous === undefined) return { snapshot: newest }
  let current: string
  try {
    current = await freezeEnv(deps, env.path)
  } catch {
    // The env cannot be read (it may be what needs undoing): offer the newest.
    return { snapshot: newest }
  }
  return !restores(newest, current) && restores(previous, current)
    ? { snapshot: previous, drops: newest.at }
    : { snapshot: newest }
}

/** Materializes an env's undo snapshot (see `undoTarget`) to a `0o600` requirements file under `snapshotDir`. */
export async function writeUndoFile(
  deps: Deps,
  env: EnvRecord
): Promise<{ file: string; snapshot: Snapshot; drops?: number }> {
  const target = await undoTarget(deps, env)
  const dir = defaultPaths(deps.home).snapshotDir
  const file = `${dir}/${undoFileName(env.id, target.snapshot.at)}`
  await deps.fs.mkdirp(dir, 0o700)
  await deps.fs.writeText(file, target.snapshot.freeze, 0o600)
  return { file, ...target }
}

/** Best effort: an undo file that cannot be listed or removed is only clutter, so it never blocks forgetting. */
async function deleteUndoFiles(deps: Deps, envId: string): Promise<void> {
  const dir = defaultPaths(deps.home).snapshotDir
  try {
    for (const entry of await deps.fs.listDir(dir)) {
      if (!entry.dir && isUndoFileFor(envId, entry.name)) await deps.fs.remove(`${dir}/${entry.name}`)
    }
  } catch {
    // no snapshot folder, or one that cannot be read
  }
}

/**
 * Everything the plugin keeps about an env: its record, every project's and workspace's choice of it, its undo snapshot and
 * the undo files written from it (`<snapshotDir>/<envId>-<digits>.txt`: only that exact name, so another env
 * whose id starts the same way keeps its files). Never touches the env's folder. Without a stored record the
 * default env is listed as the virtual one again.
 */
export async function forgetEnvState(deps: Deps, envId: string): Promise<void> {
  await deps.orca.storage.set(KEY, (await storedEnvs(deps)).filter((e) => e.id !== envId) as unknown as JsonValue)
  for (const key of [PROJECT_KEY, WORKSPACE_KEY]) {
    const all = Object.entries(await choices(deps, key))
    const left = all.filter(([, id]) => id !== envId)
    if (left.length < all.length) await deps.orca.storage.set(key, Object.fromEntries(left))
  }
  await forgetUndoState(deps, envId)
}

/** Drops an env's undo point only: its stored snapshot and the undo files written from it. */
async function forgetUndoState(deps: Deps, envId: string): Promise<void> {
  await deps.orca.storage.delete(snapshotKey(envId))
  await deleteUndoFiles(deps, envId)
}

// --- Removal and forget checks ---

/** The stored record of an env; the virtual default env (never created) has none. */
async function requireStoredEnv(deps: Deps, envId: string): Promise<EnvRecord> {
  const env = (await storedEnvs(deps)).find((e) => e.id === envId)
  if (!env) throw pluginError('env_missing', `Env "${envId}" does not exist, so there is nothing to remove`)
  return env
}

async function assertNotInUse(deps: Deps, env: EnvRecord): Promise<void> {
  if (await isEnvInUse(deps, env)) {
    throw pluginError('env_in_use', `Env "${env.name}" is used by a running marimo. Stop it in the Running tab first.`)
  }
}

/**
 * The folder `rm -rf` may delete: its own last component is not a symlink (so "Deletes <path>" is literally
 * true), it resolves (every parent symlink followed) strictly inside the resolved env folder setting, never the
 * setting's folder itself, and holds a venv (`pyvenv.cfg` or `bin/python`). Rejects with `invalid_path`.
 */
async function assertSafeFolder(deps: Deps, path: string): Promise<void> {
  const root = await envRoot(deps)
  const refuse = (why: string) => pluginError('invalid_path', `Nothing was removed: ${path} ${why}`)
  const outside = `is not inside the environment folder ${root}`
  if (!path.startsWith(`${root}/`)) throw refuse(outside)
  // A trailing slash would make lstat follow a link, hiding it.
  if (path.endsWith('/')) throw refuse('ends with a slash')
  if (await deps.fs.isSymlink(path)) throw refuse('is a symlink (only a plain folder can be removed)')
  let realRoot: string
  let real: string
  try {
    realRoot = await deps.fs.realpath(root)
  } catch {
    throw refuse(outside)
  }
  try {
    real = await deps.fs.realpath(path)
  } catch {
    throw refuse('does not exist')
  }
  if (real === realRoot || !real.startsWith(`${realRoot}/`)) throw refuse(`${outside} (it resolves to ${real})`)
  const venv = (await deps.fs.exists(`${real}/pyvenv.cfg`)) || (await deps.fs.exists(`${real}/bin/python`))
  if (!venv) throw refuse('is not a Python environment (no pyvenv.cfg or bin/python)')
}

/** Whether the env's folder passes the Remove location and venv-marker checks (not whether a server uses it). */
export async function folderRemovable(deps: Deps, env: EnvRecord): Promise<boolean> {
  if (env.kind !== 'plugin') return false
  try {
    await assertSafeFolder(deps, env.path)
    return true
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'invalid_path') return false
    throw e
  }
}

/**
 * A plugin env whose folder may be deleted, checked when the plan is made and again (with `plannedPath`, the
 * path the plan names) when it runs.
 */
export async function assertRemovable(deps: Deps, envId: string, plannedPath?: string): Promise<EnvRecord> {
  const env = await requireStoredEnv(deps, envId)
  if (env.kind !== 'plugin') {
    throw pluginError('not_owned', `Env "${env.name}" was not created by the plugin: Forget it instead (its folder stays).`)
  }
  if (plannedPath !== undefined && env.path !== plannedPath) {
    throw pluginError('invalid_path', `Nothing was removed: env "${env.name}" now points at ${env.path}, not ${plannedPath}. Plan again.`)
  }
  await assertSafeFolder(deps, env.path)
  await assertNotInUse(deps, env)
  return env
}

/**
 * An env that may be forgotten (record only, its folder is never touched): one the plugin did not create, or a
 * plugin env whose folder cannot be removed (missing, outside the env folder, a symlink, not a venv), so it is
 * never a dead row. A plugin env that passes the Remove checks is refused: Remove it instead.
 */
export async function assertForgettable(deps: Deps, envId: string): Promise<EnvRecord> {
  const env = await requireStoredEnv(deps, envId)
  if (env.kind === 'plugin' && (await folderRemovable(deps, env))) {
    throw pluginError('not_owned', `Env "${env.name}" was created by the plugin and its folder can be removed: Remove it instead.`)
  }
  await assertNotInUse(deps, env)
  return env
}

// --- Create checks ---

/**
 * Whether `record` may be created, checked when the plan is made and again when it runs. `recreate` is true
 * when the stored record with that id already owns the folder: it is then replaced, so no marimo may be using
 * it. Otherwise the folder must not exist (the plugin did not create it).
 */
export async function assertCreatable(deps: Deps, record: EnvRecord): Promise<{ recreate: boolean }> {
  const known = await assertUnlockedStoredEnv(deps, record.id)
  if (known !== null && known.path === record.path) {
    await assertNotInUse(deps, known)
    return { recreate: true }
  }
  if (await deps.fs.exists(record.path)) {
    throw pluginError('exists', `${record.path} already exists and the plugin did not create it`)
  }
  return { recreate: false }
}

// --- Plan execution lifecycle hook ---

/**
 * Re-validates env invariants before a confirmed plan opens its terminal (removal safety, lock, create
 * safety, and upgrade undo snapshot), and returns `commit()` to apply the matching state changes once the
 * terminal has opened (store snapshot, or upsert created record and drop its old undo point). What must wait
 * for the command's result is in `finishEnvPlan`.
 */
export async function prepareEnvForPlan(deps: Deps, plan: CommandPlan): Promise<{ commit: () => Promise<void> }> {
  if (plan.kind === 'remove-env') {
    if (!plan.envId || !plan.record) throw pluginError('plan_unknown', 'This remove plan is incomplete. Make it again.')
    await assertRemovable(deps, plan.envId, plan.record.path)
  }
  if (plan.envId !== undefined) await modifiableEnv(deps, plan.envId)
  if (plan.kind === 'env-create' && plan.record) await assertCreatable(deps, plan.record)
  const taken = plan.kind === 'upgrade' ? await captureSnapshot(deps, plan.envId) : null

  return {
    commit: async () => {
      if (taken) await saveSnapshot(deps, taken.envId, taken.snapshot)
      // Recorded as the terminal starts: a create that fails half way leaves a folder only its record can
      // retry or remove. `finishEnvPlan` drops the record when there is no folder.
      if (plan.kind === 'env-create' && plan.record) {
        await upsertEnv(deps, plan.record)
        // A new env: the old undo point is the previous env's freeze.
        await forgetUndoState(deps, plan.record.id)
      }
    }
  }
}

/**
 * The state changes that wait for a plan's result. The folder decides for a removed or created env, whatever
 * the command reported: a deleted env is forgotten, a folder that is still there keeps its record.
 */
export async function finishEnvPlan(
  deps: Deps,
  plan: Pick<CommandPlan, 'kind' | 'envId' | 'record' | 'undoDrops'>,
  ok: boolean
): Promise<void> {
  if (plan.kind === 'undo' && ok && plan.envId !== undefined && plan.undoDrops !== undefined) {
    await dropNewestSnapshot(deps, plan.envId, plan.undoDrops)
  }
  const { record } = plan
  if (!record || (plan.kind !== 'remove-env' && plan.kind !== 'env-create')) return
  if (await deps.fs.exists(record.path)) return
  const stored = (await storedEnvs(deps)).find((e) => e.id === record.id)
  if (stored?.path === record.path) await forgetEnvState(deps, record.id)
}
