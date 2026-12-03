import type { OrcaWorkerApi } from 'orca/worker'
import { checkAvailability } from '../core/availability'
import { pluginError } from '../core/errors'
import type { Deps } from '../worker/deps'
import { findEnv } from '../worker/env-store'
import { focusedWorkspacePath } from '../worker/workspaces'

export function registerStatusHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('status.get', async ({ envId }) => {
    const id = envId ?? 'default'
    const env = await findEnv(deps, id)
    if (!env) throw pluginError('env_missing', `Env "${id}" does not exist`)
    return { rows: await checkAvailability(deps, env, await focusedWorkspacePath(deps)) }
  })
}
