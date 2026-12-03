// The Packages tab's extras requests: which optional extras (`marimo[sql]`) a package has and how many
// of their packages are installed, and the plan that adds one. The plan runs only after Confirm.
import type { OrcaWorkerApi } from 'orca/worker'
import { joinCommand } from '../core/shell'
import type { CommandPlan } from '../protocol'
import type { Deps } from '../worker/deps'
import { modifiableEnv, readableEnv } from '../worker/env-store'
import { savePlan } from '../worker/plans'
import { cleanDist, cleanExtra, listExtras, pipCheckCommand } from '../worker/uv-env'

const APPROXIMATE = 'Counts are approximate (environment markers are ignored).'

export function registerExtrasHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('extras.list', async ({ envId, dist }) => {
    const name = cleanDist(dist)
    const env = await readableEnv(deps, envId)
    return listExtras(deps, env.path, name)
  })

  orca.panels.handle('extras.planAdd', async ({ envId, dist, extra }) => {
    const name = cleanDist(dist)
    const extraName = cleanExtra(extra)
    const env = await modifiableEnv(deps, envId)
    const spec = `${name}[${extraName}]`
    return savePlan(deps, {
      title: `Add ${spec} to ${env.name}`,
      commands: [
        joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, spec]),
        pipCheckCommand(env.path)
      ],
      warnings: [APPROXIMATE],
      envId: env.id,
      kind: 'install'
    } satisfies Omit<CommandPlan, 'id'>)
  })
}
