// The plugin's own worker. Orca starts it on the panel's first plugin.request and transpiles
// this file when it loads: no build step. A save restarts it and drops its in-memory state, so
// anything that must last lives in orca.storage (the storage:own capability).
// The worker's cwd is `/`: always use absolute paths.
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerCommands } from './handlers/commands'
import { registerEnvHandlers } from './handlers/envs'
import { registerExtrasHandlers } from './handlers/extras'
import { registerLibraryHandlers } from './handlers/library'
import { registerNotebookHandlers } from './handlers/notebooks'
import { registerOpenByTextHandlers } from './handlers/openByText'
import { registerPackageHandlers } from './handlers/packages'
import { registerRuntimeHandlers } from './handlers/runtimes'
import { registerStatusHandlers } from './handlers/status'
import { registerUpdateHandlers } from './handlers/updates'
import { makeDeps, type Deps } from './worker/deps'

/** Registers every handler. Later tasks add their lines here. */
export function activateWith(orca: OrcaWorkerApi, deps: Deps): void {
  registerNotebookHandlers(orca, deps)
  registerStatusHandlers(orca, deps)
  registerEnvHandlers(orca, deps)
  registerRuntimeHandlers(orca, deps)
  registerOpenByTextHandlers(orca, deps)
  registerPackageHandlers(orca, deps)
  registerUpdateHandlers(orca, deps)
  registerExtrasHandlers(orca, deps)
  registerLibraryHandlers(orca, deps)
  registerCommands(orca, deps)
}

export default function activate(orca: OrcaWorkerApi): void {
  // import.meta.url is src/worker.ts, so '..' is the plugin folder.
  const pluginDir = fileURLToPath(new URL('..', import.meta.url))
  activateWith(orca, makeDeps(orca, pluginDir))
}
