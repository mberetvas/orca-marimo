import type { OrcaWorkerApi } from 'orca/worker'
import type { NotebookInfo, NotebookSource } from '../protocol'
import { parseNotebookMeta } from '../core/notebook'
import { findNotebooks } from '../core/scan'
import type { Deps } from '../worker/deps'
import { focusedWorkspaceId, libraryRoot, listLocalWorkspaces } from '../worker/workspaces'

/** Notebooks listed per scanned root; one more is read to tell "exactly the limit" from "more". */
const LIMIT = 500

/**
 * The notebooks of `source`. `this` is the focused workspace alone (no focused workspace: no rows, with a
 * reason). With `onlyWorkspace`, the project part scans just that workspace (`null`: none), so a caller
 * that cares about one workspace does not read every checkout.
 */
export async function listNotebooks(
  deps: Deps,
  source: NotebookSource,
  onlyWorkspace?: string | null
): Promise<{ notebooks: NotebookInfo[]; truncated: boolean; reason?: 'no_focused_project' }> {
  if (source === 'this') {
    const id = await focusedWorkspaceId(deps)
    if (!id) return { notebooks: [], truncated: false, reason: 'no_focused_project' }
    return listNotebooks(deps, 'project', id)
  }
  const scan = async (
    root: string,
    where: { workspaceId: string | null; workspaceName: string | null; projectName: string | null },
    from: NotebookInfo['source']
  ): Promise<{ notebooks: NotebookInfo[]; truncated: boolean }> => {
    const paths = await findNotebooks(deps.fs, root, LIMIT + 1)
    const notebooks: NotebookInfo[] = []
    for (const path of paths.slice(0, LIMIT)) {
      try {
        notebooks.push({
          path,
          ...where,
          source: from,
          ...parseNotebookMeta(await deps.fs.readText(path, 1024 * 1024))
        })
      } catch {
        // vanished between scan and read
      }
    }
    return { notebooks, truncated: paths.length > LIMIT }
  }

  const project = async () => {
    const workspaces = await listLocalWorkspaces(deps)
    const out: NotebookInfo[] = []
    let truncated = false
    for (const w of workspaces) {
      if (onlyWorkspace !== undefined && w.id !== onlyWorkspace) continue
      const r = await scan(
        w.path,
        { workspaceId: w.id, workspaceName: w.name, projectName: w.project ?? null },
        'project'
      )
      out.push(...r.notebooks)
      truncated ||= r.truncated
    }
    return { notebooks: out, truncated }
  }

  const library = async () => {
    return scan(await libraryRoot(deps), { workspaceId: null, workspaceName: null, projectName: null }, 'library')
  }

  const parts = []
  if (source === 'project' || source === 'all') parts.push(await project())
  if (source === 'library' || source === 'all') parts.push(await library())
  const notebooks = parts.flatMap((p) => p.notebooks)
  // A library inside a scanned workspace is found twice: it is listed once, as a library row.
  const libraryPaths = new Set(notebooks.filter((n) => n.source === 'library').map((n) => n.path))
  return {
    notebooks: notebooks.filter((n) => n.source === 'library' || !libraryPaths.has(n.path)),
    truncated: parts.some((p) => p.truncated)
  }
}

export function registerNotebookHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('notebooks.list', async ({ source }) => listNotebooks(deps, source))
}
