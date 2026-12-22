// Workspace and library lookup: local-workspace filtering, focused workspace resolution,
// deepest-containing workspace lookup for notebooks, and `libraryPath` normalization.
import { pluginError } from '../core/errors'
import { defaultPaths, expandHome, isInside } from '../core/paths'
import type { Deps } from './deps'

export interface Workspace {
  id: string
  kind: 'worktree' | 'folder'
  name: string
  project?: string | null
  projectId?: string | null
  path: string
  branch?: string | null
  hostId: string | null
}

/** Strips trailing slashes from a path, keeping `/` as `/`. */
function stripTrailingSlashes(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p
}

/** True for workspaces on this computer, whatever `hostId` spelling Orca uses for it. */
export function isLocalWorkspace(w: { hostId: string | null }): boolean {
  return w.hostId === null || w.hostId === 'local'
}

/** Every local workspace Orca knows about. */
export async function listLocalWorkspaces(deps: Deps): Promise<Workspace[]> {
  const { workspaces } = await deps.orca.host.call('workspace.list')
  return workspaces.filter(isLocalWorkspace)
}

/** The focused workspace id, or null when none is focused. */
export async function focusedWorkspaceId(deps: Deps): Promise<string | null> {
  const context = await deps.orca.host.call('workspace.readContext')
  return context?.workspaceId ?? null
}

/**
 * The focused workspace, where plan terminals open; rejects `no_workspace` when none is focused or it is not
 * a local one (plan commands name paths on this computer, so they must never run on a remote host).
 */
export async function targetWorkspace(deps: Deps): Promise<string> {
  const id = await focusedWorkspaceId(deps)
  if (!id) throw pluginError('no_workspace', 'Focus a workspace first')
  if (!(await findWorkspace(deps, id))) {
    throw pluginError('no_workspace', 'Focus a local workspace first: this runs on this computer, not on a remote host')
  }
  return id
}

/** The focused workspace and its project id, or both null when none is focused. */
export async function currentWorkspace(deps: Deps): Promise<{ workspaceId: string | null; projectId: string | null }> {
  const workspaceId = await focusedWorkspaceId(deps)
  if (workspaceId === null) return { workspaceId: null, projectId: null }
  const { workspaces } = await deps.orca.host.call('workspace.list')
  return { workspaceId, projectId: workspaces.find((w) => w.id === workspaceId)?.projectId ?? null }
}

/** The path of the focused local workspace; null when none is focused, it is remote, or the lookup fails. */
export async function focusedWorkspacePath(deps: Deps): Promise<string | null> {
  try {
    const id = await focusedWorkspaceId(deps)
    if (!id) return null
    const ws = (await listLocalWorkspaces(deps)).find((w) => w.id === id)
    return ws?.path ?? null
  } catch {
    return null
  }
}

/** The local workspace with this id, or null when it is gone (or lives on another host). */
export async function findWorkspace(deps: Deps, id: string): Promise<Workspace | null> {
  return (await listLocalWorkspaces(deps)).find((w) => w.id === id) ?? null
}

/**
 * The workspace the notebook belongs to: the one named, else the deepest local one holding its path,
 * else the focused one if it is local. `id` is null when none of those exists.
 */
export async function workspaceForNotebook(
  deps: Deps,
  notebook: string,
  workspaceId: string | null
): Promise<{ id: string | null; ws: Workspace | null }> {
  const local = await listLocalWorkspaces(deps)
  const named = workspaceId !== null ? local.find((w) => w.id === workspaceId) : undefined
  const holding = local
    .filter((w) => isInside(w.path, notebook))
    .sort((a, b) => b.path.length - a.path.length)[0]
  const found = named ?? holding
  if (found) return { id: found.id, ws: found }
  // Only "nothing is focused" means no workspace; any other failure is a real error to show.
  const focused = await focusedWorkspaceId(deps)
  const ws = local.find((w) => w.id === focused) ?? null
  return { id: ws?.id ?? null, ws }
}

/** The library folder: the `libraryPath` setting (`~` expanded, no trailing slash) or the default. */
export async function libraryRoot(deps: Deps): Promise<string> {
  const setting = await deps.orca.settings.get('libraryPath')
  const root =
    typeof setting === 'string' && setting.trim() !== ''
      ? expandHome(setting.trim(), deps.home)
      : defaultPaths(deps.home).library
  return stripTrailingSlashes(root)
}

/** The library folder, verified to be an absolute path (for commands and file writes). */
export async function requireAbsoluteLibrary(deps: Deps): Promise<string> {
  const lib = await libraryRoot(deps)
  if (!lib.startsWith('/')) {
    throw pluginError('invalid_path', `The library folder must be an absolute path (it is "${lib}"). Fix the setting.`)
  }
  return lib
}

/** True when a local workspace sits exactly on `lib` (not inside it, not on another host). */
export async function isLibraryRegistered(deps: Deps, lib: string): Promise<boolean> {
  const target = stripTrailingSlashes(lib)
  return (await listLocalWorkspaces(deps)).some((w) => stripTrailingSlashes(w.path) === target)
}
