// notebook.openByText: the badge editor only has the text of the file it shows (an editor never gets a
// path), so it sends the text's SHA-256 and the worker finds the file that has it.
import type { OrcaWorkerApi } from 'orca/worker'
import { textHash } from '../core/notebook'
import type { Deps } from '../worker/deps'
import { openNotebook } from '../worker/runtime-manager'
import { listNotebooks } from './notebooks'

export function registerOpenByTextHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('notebook.openByText', async ({ hash }) => {
    // `truncated`: some folder held more notebooks than the listing reads, so a miss may not be final.
    const { notebooks, truncated } = await listNotebooks(deps, 'all')
    // A file can sit in two workspaces (nested checkouts): one candidate per path.
    const paths = [...new Set(notebooks.map((n) => n.path))]
    const candidates: string[] = []
    let skipped = 0
    for (const path of paths) {
      // An unreadable file, or a relative path from a misconfigured library, must not fail the whole lookup.
      if (!path.startsWith('/')) {
        skipped++
        continue
      }
      try {
        // The whole file: the editor hashes all the text it holds. Only one is in memory at a time.
        if (textHash(await deps.fs.readText(path)) === hash) candidates.push(path)
      } catch {
        skipped++
      }
    }
    if (candidates.length === 1) {
      await openNotebook(deps, candidates[0], null)
      return { opened: candidates[0], skipped, truncated }
    }
    return { candidates, skipped, truncated }
  })
}
