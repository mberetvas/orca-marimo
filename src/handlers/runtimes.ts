// notebook.open, runtimes.list, runtime.reopen, runtime.stop: thin protocol registrations over
// the runtime manager, which also sweeps stale redirect files on worker activation.
import type { OrcaWorkerApi } from 'orca/worker'
import type { Deps } from '../worker/deps'
import { listRuntimes, openNotebook, reopenRuntime, stopRuntime, sweepOpenFiles } from '../worker/runtime-manager'

export function registerRuntimeHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('notebook.open', ({ path, workspaceId }) => openNotebook(deps, path, workspaceId))
  orca.panels.handle('runtimes.list', () => listRuntimes(deps))
  orca.panels.handle('runtime.reopen', ({ port }) => reopenRuntime(deps, port))
  orca.panels.handle('runtime.stop', ({ port }) => stopRuntime(deps, port))
  // A restart drops the 30 s delete timers of the system browser's redirect files: clear the leftovers.
  void sweepOpenFiles(deps)
}
