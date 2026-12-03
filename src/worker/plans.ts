// The shared command-plan store and runner. Every mutating feature saves a plan, the panel shows
// it, and only `runPlan` (after Confirm) starts it, in a visible terminal.
import type { JsonValue } from 'orca/worker'
import { pluginError } from '../core/errors'
import type { CommandPlan } from '../protocol'
import type { Deps } from './deps'
import { prepareEnvForPlan } from './env-store'

const planKey = (id: string) => `plans:${id}`

export async function savePlan(deps: Deps, plan: Omit<CommandPlan, 'id'>): Promise<CommandPlan> {
  const saved: CommandPlan = { ...plan, id: deps.randomToken().slice(0, 12) }
  await deps.orca.storage.set(planKey(saved.id), saved as unknown as JsonValue)
  return saved
}

export async function loadPlan(deps: Deps, id: string): Promise<CommandPlan | null> {
  const value = await deps.orca.storage.get(planKey(id))
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as unknown as CommandPlan) : null
}

export async function deletePlan(deps: Deps, id: string): Promise<void> {
  await deps.orca.storage.delete(planKey(id))
}

/**
 * A `copy` plan: copies the file itself, no terminal. The target is checked again (and the copy refuses
 * to replace a file), so a file that appeared since the plan was made is never overwritten.
 */
async function runCopy(deps: Deps, plan: CommandPlan): Promise<void> {
  if (!plan.copy) throw pluginError('plan_unknown', 'This copy plan is incomplete. Make it again.')
  const { src, dest } = plan.copy
  const taken = () => pluginError('exists', `${dest} already exists, so nothing was copied`)
  if (await deps.fs.exists(dest)) throw taken()
  if (!(await deps.fs.exists(src))) throw pluginError('invalid_path', `${src} no longer exists, so nothing was copied`)
  await deps.fs.mkdirp(dest.slice(0, dest.lastIndexOf('/')) || '/')
  try {
    await deps.fs.copyFile(src, dest)
  } catch (e) {
    if ((e as { code?: string } | null)?.code === 'EEXIST') throw taken()
    throw e
  }
}

/**
 * Runs a stored plan after Confirm. A terminal plan opens in `workspace` (resolved only for plans that
 * need a terminal); a `copy` plan copies the file and returns `terminalId: null`.
 */
export async function runPlan(
  deps: Deps,
  id: string,
  workspace: string | (() => Promise<string>)
): Promise<{ terminalId: string | null }> {
  const plan = await loadPlan(deps, id)
  if (!plan) throw pluginError('plan_unknown', 'This plan is no longer available. Make it again.')
  if (plan.kind === 'copy') {
    await runCopy(deps, plan)
    await deletePlan(deps, id)
    return { terminalId: null }
  }
  const workspaceId = typeof workspace === 'string' ? workspace : await workspace()
  // Every env check of the plan is made again: the folder, lock, or record may have changed since it was shown.
  const envCommit = await prepareEnvForPlan(deps, plan)
  const { terminalId } = await deps.orca.host.call('terminal.create', {
    workspaceId,
    title: plan.title,
    command: plan.commands.join(' && ')
  })
  await envCommit.commit()
  await deletePlan(deps, id)
  return { terminalId }
}
