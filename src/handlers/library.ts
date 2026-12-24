// The plugin-owned notebook library: a new notebook, copies between the library and projects, and the
// two one-off setups (add the folder to Orca, version it with git).
import type { OrcaWorkerApi } from 'orca/worker'
import { resolveLaunchEnv } from '../core/envs'
import { pluginError } from '../core/errors'
import { COPY_WARNING, copyLine, copyTarget, isProjectTarget, notebookNameError, PROJECT_WARNING } from '../core/library'
import { isMarimoNotebook } from '../core/notebook'
import { isInside } from '../core/paths'
import { joinCommand } from '../core/shell'
import type { Deps } from '../worker/deps'
import { listEnvs } from '../worker/env-store'
import { savePlan } from '../worker/plans'
import {
  isLibraryRegistered,
  libraryRoot,
  listLocalWorkspaces,
  requireAbsoluteLibrary,
  workspaceForNotebook
} from '../worker/workspaces'
import { prepareLaunch, startNotebook } from '../worker/runtime-manager'

/** The smallest notebook marimo accepts: one empty cell. `templates/notebook.py` (Orca's + menu) is the same text. */
export const NEW_NOTEBOOK = `import marimo

app = marimo.App()


@app.cell
def _():
    return


if __name__ == "__main__":
    app.run()
`

export function registerLibraryHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('workspaces.list', async () => ({
    workspaces: (await listLocalWorkspaces(deps)).map((w) => ({
      id: w.id,
      name: w.name,
      project: w.project ?? null,
      path: w.path
    }))
  }))

  orca.panels.handle('library.status', async () => {
    const path = await libraryRoot(deps)
    return {
      path,
      registered: await isLibraryRegistered(deps, path),
      git: await deps.fs.exists(`${path}/.git`)
    }
  })

  orca.panels.handle('library.new', async ({ name }) => {
    const bad = notebookNameError(name)
    if (bad !== null) throw pluginError('invalid_name', bad)
    const lib = await requireAbsoluteLibrary(deps)
    const path = `${lib}/${name}.py`
    if (await deps.fs.exists(path)) throw pluginError('exists', `${path} already exists`)
    // A brand-new file is always a sandbox launch on the default env.
    const launch = resolveLaunchEnv({
      hasInlineDeps: true,
      projectEnvId: null,
      envs: await listEnvs(deps),
      defaultEnvId: 'default'
    })
    const { id, ws } = await workspaceForNotebook(deps, path, null)
    // Refuse before the first write: a folder or skeleton left behind would make a retry fail with `exists`.
    const prepared = await prepareLaunch(deps, { launch, terminalWorkspace: id, ws })
    await deps.fs.mkdirp(lib)
    // `marimo edit` leaves a 0-byte file until the first save, which the notebook list hides and a copy
    // refuses. Write the skeleton ourselves, exclusively: never over a file that appeared since the check.
    // If the launch then fails after the preflight (marimo does not print a URL) the file stays; it is a valid empty notebook.
    await deps.fs.createText(path, NEW_NOTEBOOK).catch((e: unknown) => {
      if ((e as { code?: string }).code === 'EEXIST') throw pluginError('exists', `${path} already exists`)
      throw e
    })
    const started = await startNotebook(deps, path, prepared)
    return { path, ...started }
  })

  orca.panels.handle('library.planCopy', async ({ src, destDir }) => {
    if (!src.startsWith('/') || !destDir.startsWith('/')) {
      throw pluginError('invalid_path', 'Copy needs absolute paths for the notebook and the folder')
    }
    const isNotebook = await deps.fs
      .readText(src, 1024 * 1024)
      .then(isMarimoNotebook)
      .catch(() => false)
    if (!isNotebook) throw pluginError('invalid_path', `${src} is not a marimo notebook file`)
    const dest = copyTarget(src, destDir)
    if (await deps.fs.exists(dest)) throw pluginError('exists', `${dest} already exists`)
    // The library is not a project, so a workspace on it (or inside it) does not make a copy "write into a project".
    const lib = await libraryRoot(deps)
    const roots = (await listLocalWorkspaces(deps)).map((w) => w.path).filter((path) => !isInside(lib, path))
    return savePlan(deps, {
      title: `Copy ${src.slice(src.lastIndexOf('/') + 1)}`,
      commands: [copyLine(src, dest)],
      warnings: [COPY_WARNING, ...(isProjectTarget(roots, dest) ? [PROJECT_WARNING] : [])],
      kind: 'copy',
      copy: { src, dest }
    })
  })

  /** `mkdir -p` first when the folder is not there yet: both commands need it to exist, and the plan shows it. */
  const withFolder = async (lib: string, command: string[]): Promise<string[]> => [
    ...((await deps.fs.exists(lib)) ? [] : [joinCommand(['mkdir', '-p', lib])]),
    joinCommand(command)
  ]

  orca.panels.handle('library.planRegister', async () => {
    const lib = await requireAbsoluteLibrary(deps)
    // `orca` is not on the worker's PATH, and a bare `orca` in a terminal may be another program.
    const bin = await deps.orcaBin().catch(() => null)
    if (bin === null) {
      throw pluginError('orca_missing', 'The Orca CLI was not found, so the library cannot be added. See the checklist in the Envs tab.')
    }
    if (await isLibraryRegistered(deps, lib)) {
      throw pluginError('exists', `${lib} is already added to Orca`)
    }
    return savePlan(deps, {
      title: 'Add the notebook library to Orca',
      commands: await withFolder(lib, [bin, 'repo', 'add', '--path', lib, '--kind', 'folder']),
      warnings: ['Adds the library folder to Orca as a folder workspace.'],
      kind: 'repo-add'
    })
  })

  orca.panels.handle('library.planGitInit', async () => {
    const lib = await requireAbsoluteLibrary(deps)
    if (await deps.fs.exists(`${lib}/.git`)) throw pluginError('exists', `${lib} already has a .git folder`)
    return savePlan(deps, {
      title: 'Version the notebook library with git',
      commands: await withFolder(lib, ['git', '-C', lib, 'init']),
      warnings: ['Creates a .git folder in the library. It does not commit anything.'],
      kind: 'git-init'
    })
  })
}
