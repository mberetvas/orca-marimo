import type { OrcaWorkerApi } from 'orca/worker'
import { versionOf } from '../core/availability'
import { createEnvCommands, unsafePackage, validEnvName } from '../core/envs'
import { pluginError } from '../core/errors'
import { expandHome } from '../core/paths'
import { shellQuote } from '../core/shell'
import type { EnvRecord } from '../protocol'
import type { Deps } from '../worker/deps'
import {
  assertForgettable,
  assertRemovable,
  assertUnlockedStoredEnv,
  envRoot,
  folderRemovable,
  forgetEnvState,
  knownEnv,
  listEnvs,
  projectEnvId,
  setProjectEnv,
  storedEnvs,
  upsertEnv
} from '../worker/env-store'
import { deletePlan, runPlan, savePlan } from '../worker/plans'
import { currentWorkspace, targetWorkspace } from '../worker/workspaces'

/** A Python version request such as `3.12` or `3.12.4`: never something `uv` could read as a flag. */
const PYTHON = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

/** `/home/u/work/.venv` -> `work/.venv`; `/home/u/envs/data` -> `data`. */
function nameOf(path: string): string {
  const parts = path.split('/').filter(Boolean)
  const last = parts[parts.length - 1] ?? path
  const hidden = last.startsWith('.') || last === 'venv' || last === 'env'
  return hidden && parts.length > 1 ? `${parts[parts.length - 2]}/${last}` : last
}

export function registerEnvHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('envs.list', async ({ projectId }) => {
    const envs = await listEnvs(deps)
    const stored = new Set((await storedEnvs(deps)).map((e) => e.id))
    const withVersion = await Promise.all(
      envs.map(async (env) => {
        const r = await deps.run.run(`${env.path}/bin/marimo`, ['--version'])
        const isStored = stored.has(env.id)
        return {
          ...env,
          marimoVersion: r.code === 0 ? versionOf(r.stdout) : null,
          stored: isStored,
          removable: isStored && (await folderRemovable(deps, env))
        }
      })
    )
    return { envs: withVersion, projectEnv: await projectEnvId(deps, projectId) }
  })

  orca.panels.handle('envs.planCreate', async ({ name, python, packages }) => {
    if (!validEnvName(name)) {
      throw pluginError('invalid_name', 'Use lowercase letters, digits, - and _, starting with a letter or digit')
    }
    const version = python?.trim() || null
    if (version !== null && !PYTHON.test(version)) {
      throw pluginError('invalid_name', 'Python version must look like 3.12')
    }
    const extra = (packages ?? []).map((p) => p.trim()).filter((p) => p !== '')
    if (extra.some(unsafePackage)) {
      throw pluginError('invalid_name', 'Package names cannot start with - or contain control characters')
    }

    const path = `${await envRoot(deps)}/${name}`
    const known = await assertUnlockedStoredEnv(deps, name)
    // `--clear` wipes the folder, so it is only for the folder the plugin record already owns.
    const recreate = known !== null && known.path === path
    if (!recreate && (await deps.fs.exists(path))) {
      throw pluginError('exists', `${path} already exists and the plugin did not create it`)
    }
    const record: EnvRecord = { id: name, name, path, kind: 'plugin', allowChanges: false }
    return savePlan(deps, {
      title: `Create env ${name}`,
      commands: createEnvCommands(path, version, extra, recreate),
      warnings: ['Downloads marimo and the packages from PyPI', ...(recreate ? ['Replaces the existing env'] : [])],
      kind: 'env-create',
      record
    })
  })

  orca.panels.handle('envs.addExisting', async ({ path }) => {
    const root = expandHome(path.trim(), deps.home).replace(/(.)\/+$/, '$1')
    if (!root.startsWith('/')) throw pluginError('env_missing', 'Give the absolute path of the env folder')
    if (!(await deps.fs.exists(`${root}/bin/marimo`))) {
      throw pluginError('env_missing', `No marimo found at ${root}/bin/marimo`)
    }
    const known = (await storedEnvs(deps)).find((e) => e.path === root)
    if (known) return { env: known }
    const env: EnvRecord = {
      id: `existing:${deps.randomToken().slice(0, 8)}`,
      name: nameOf(root),
      path: root,
      kind: 'existing',
      allowChanges: false
    }
    await upsertEnv(deps, env)
    return { env }
  })

  orca.panels.handle('envs.planRemove', async ({ envId }) => {
    const env = await assertRemovable(deps, envId)
    return savePlan(deps, {
      title: `Remove env ${env.name}`,
      commands: [`rm -rf -- ${shellQuote(env.path)}`],
      warnings: [`Deletes ${env.path} and everything installed in it. This cannot be undone.`],
      envId: env.id,
      record: env,
      kind: 'remove-env'
    })
  })

  orca.panels.handle('envs.forget', async ({ envId }) => {
    await assertForgettable(deps, envId)
    await forgetEnvState(deps, envId)
    return { ok: true as const }
  })

  orca.panels.handle('envs.setAllowChanges', async ({ id, allow }) => {
    const env = await knownEnv(deps, id)
    if (env.kind === 'plugin') return { env }
    const next = { ...env, allowChanges: allow }
    await upsertEnv(deps, next)
    return { env: next }
  })

  orca.panels.handle('envs.chooseForProject', async ({ projectId, envId }) => {
    if (envId !== null) await knownEnv(deps, envId)
    await setProjectEnv(deps, projectId, envId)
    return { projectEnv: envId }
  })

  orca.panels.handle('plan.run', async ({ id }) => runPlan(deps, id, () => targetWorkspace(deps)))

  orca.panels.handle('plan.cancel', async ({ id }) => {
    await deletePlan(deps, id)
    return { ok: true as const }
  })

  orca.panels.handle('workspace.current', () => currentWorkspace(deps))
}
