// The command palette entry. Orca gives a command no file, so it opens the notebook shown last.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../worker/deps'
import { lastNotebook, openNotebook } from '../worker/runtime-manager'

/** Answered after this at the latest: a cold start takes longer than Orca waits for a command. */
const ANSWER_MS = 15_000

/** A string answer is what Orca shows the person. */
export async function openLast(deps: Deps): Promise<string> {
  const path = await lastNotebook(deps)
  if (path === null) return 'No notebook has been opened yet. Open one from the Marimo panel first.'
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (!(await deps.fs.exists(path))) return `${path} no longer exists. Open another notebook from the Marimo panel.`
  const opened = openNotebook(deps, path, null).then(
    () => `Opened ${name}`,
    (e: unknown) => {
      const message = e instanceof Error ? e.message : String(e)
      deps.orca.log(`openLastNotebook failed: ${(e as { code?: string } | null)?.code ?? 'error'}`)
      return message
    }
  )
  const slow = deps.sleep(ANSWER_MS).then(() => `Starting ${name}. Its tab opens when marimo is ready; if it does not, look at its terminal.`)
  return Promise.race([opened, slow])
}

export function registerCommands(orca: OrcaWorkerApi, deps: Deps): void {
  orca.commands.register('openLastNotebook', () => openLast(deps))
}
