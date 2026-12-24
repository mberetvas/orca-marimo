// notebook.open, runtimes.list, runtime.reopen, runtime.pair, runtime.stop: thin protocol registrations over
// the runtime manager, which also sweeps stale redirect files on worker activation.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../worker/deps'
import { pairWithAgent } from '../worker/pairing'
import { listRuntimes, openNotebook, reopenRuntime, scrubStoredTokens, stopRuntime, sweepOpenFiles } from '../worker/runtime-manager'

export function registerRuntimeHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('notebook.open', ({ path, workspaceId, trustInlineDeps }) =>
    openNotebook(deps, path, workspaceId, trustInlineDeps === true)
  )
  orca.panels.handle('runtimes.list', () => listRuntimes(deps))
  orca.panels.handle('runtime.reopen', ({ port }) => reopenRuntime(deps, port))
  orca.panels.handle('runtime.pair', ({ port, agent }) => pairWithAgent(deps, port, agent))
  orca.panels.handle('runtime.stop', ({ port }) => stopRuntime(deps, port))
  // A restart drops the 30 s delete timers of the system browser's redirect files: clear the leftovers.
  void sweepOpenFiles(deps)
  // Records saved by an older version hold the token in their url: rewrite them without it.
  void scrubStoredTokens(deps).catch(() => {})
}
