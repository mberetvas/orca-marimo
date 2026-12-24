// Plans whose terminal has opened: what they did, and the state changes that wait for their result. A run is
// kept in storage because the worker may stop while a command still runs; whoever asks next settles it.
import type { JsonValue } from 'orca/worker'
import { defaultPaths } from '../core/paths'
import { readOutcome } from '../core/plan-record'
import type { CommandPlan, PlanRun } from '../protocol'
import type { Deps } from './deps'
import { finishEnvPlan } from './env-store'

const KEY = 'planRuns'
/** Settled runs kept until the panel dismisses them. */
const MAX_SETTLED = 5
/** A new terminal may not be listed at once: a missing one means nothing before this. */
const TERMINAL_GRACE_MS = 15_000
const POLL_MS = 1000
/** One `plan.wait` stays well under Orca's 120 s request cap. */
const WAIT_POLLS = 90

type StoredRun = PlanRun & {
  plan: Pick<CommandPlan, 'kind' | 'envId' | 'record' | 'undoDrops'>
  steps: number
  /** The last step is `uv pip check`: the change itself succeeded when only that fails. */
  checked: boolean
  terminalId: string
  workspaceId: string
  startedAt: number
}

const dirOf = (deps: Deps) => defaultPaths(deps.home).resultDir
export const resultFile = (deps: Deps, id: string) => `${dirOf(deps)}/${id}`

// Every change of the stored runs goes through one queue per worker: two readers must not settle one run twice.
const tails = new WeakMap<Deps, Promise<unknown>>()
function locked<T>(deps: Deps, task: () => Promise<T>): Promise<T> {
  const result = (tails.get(deps) ?? Promise.resolve()).then(task)
  tails.set(deps, result.catch(() => {}))
  return result
}

async function load(deps: Deps): Promise<StoredRun[]> {
  const v = await deps.orca.storage.get(KEY)
  return Array.isArray(v) ? (v as unknown as StoredRun[]) : []
}
const store = (deps: Deps, runs: StoredRun[]) => deps.orca.storage.set(KEY, runs as unknown as JsonValue)

const publicRun = ({ id, title, kind, state, message }: StoredRun): PlanRun => ({ id, title, kind, state, message })

/** An empty place for the plan's result, made before its terminal opens. */
export async function prepareResult(deps: Deps, id: string): Promise<string> {
  await deps.fs.mkdirp(dirOf(deps), 0o700)
  await deps.fs.remove(resultFile(deps, id))
  return resultFile(deps, id)
}

export function trackRun(deps: Deps, plan: CommandPlan, terminal: { terminalId: string; workspaceId: string }): Promise<void> {
  return locked(deps, async () => {
    const { kind, envId, record, undoDrops } = plan
    const run: StoredRun = {
      id: plan.id,
      title: plan.title,
      kind,
      state: 'running',
      message: null,
      plan: { kind, ...(envId === undefined ? {} : { envId }), ...(record ? { record } : {}), ...(undoDrops === undefined ? {} : { undoDrops }) },
      steps: plan.commands.length,
      checked: plan.commands.length > 1 && plan.commands[plan.commands.length - 1].startsWith("'uv' 'pip' 'check'"),
      ...terminal,
      startedAt: deps.now()
    }
    await store(deps, [...(await load(deps)).filter((r) => r.id !== plan.id), run])
  })
}

const readResult = (deps: Deps, run: StoredRun) =>
  deps.fs.readText(resultFile(deps, run.id), 4096).catch(() => '').then((text) => readOutcome(text, run.steps))

/** Whether the run's terminal is known to be gone; unsure is false. */
async function terminalGone(deps: Deps, run: StoredRun): Promise<boolean> {
  if (deps.now() - run.startedAt < TERMINAL_GRACE_MS) return false
  try {
    const { terminals, truncated } = await deps.orca.host.call('terminal.list', { workspaceId: run.workspaceId })
    return !truncated && !terminals.some((t) => t.id === run.terminalId)
  } catch {
    return false
  }
}

type Ending = Pick<PlanRun, 'message'> & { state: Exclude<PlanRun['state'], 'running'> }

async function endingOf(deps: Deps, run: StoredRun): Promise<Ending | null> {
  let outcome = await readResult(deps, run)
  if (outcome.state === 'running') {
    if (!(await terminalGone(deps, run))) return null
    outcome = await readResult(deps, run) // it may have finished just before its terminal closed
    if (outcome.state === 'running') return { state: 'unknown', message: 'its terminal closed before it finished' }
  }
  if (outcome.state === 'ok') return { state: 'ok', message: null }
  if (run.checked && outcome.step === run.steps) {
    return { state: 'conflicts', message: 'done, but uv pip check found packages that do not fit together. Its terminal lists them.' }
  }
  return { state: 'failed', message: `step ${outcome.step} of ${run.steps} failed. Its terminal says why.` }
}

async function settle(deps: Deps, run: StoredRun, ending: Ending): Promise<StoredRun> {
  await finishEnvPlan(deps, run.plan, ending.state === 'ok' || ending.state === 'conflicts')
  await deps.fs.remove(resultFile(deps, run.id)).catch(() => {})
  return { ...run, ...ending }
}

/** Applies the result of every run that has ended, and returns all runs, oldest first. */
export function settleRuns(deps: Deps): Promise<PlanRun[]> {
  return locked(deps, async () => {
    const runs = await load(deps)
    if (!runs.some((r) => r.state === 'running')) return runs.map(publicRun)
    let changed = false
    const next: StoredRun[] = []
    for (const run of runs) {
      const ending = run.state === 'running' ? await endingOf(deps, run) : null
      changed ||= ending !== null
      next.push(ending === null ? run : await settle(deps, run, ending))
    }
    if (!changed) return runs.map(publicRun)
    const old = next.filter((r) => r.state !== 'running').slice(0, -MAX_SETTLED)
    const kept = next.filter((r) => !old.includes(r))
    await store(deps, kept)
    return kept.map(publicRun)
  })
}

const states = (runs: PlanRun[]) => runs.map((r) => `${r.id}:${r.state}`).join()

/** Answers as soon as a run ends (or another starts), or after about 90 s; at once when none is running. */
export async function waitForRuns(deps: Deps, signal?: AbortSignal): Promise<PlanRun[]> {
  let runs = await settleRuns(deps)
  if (!runs.some((r) => r.state === 'running')) return runs
  const before = states(runs)
  for (let i = 0; i < WAIT_POLLS && !signal?.aborted; i++) {
    await deps.sleep(POLL_MS)
    runs = await settleRuns(deps)
    if (states(runs) !== before) break
  }
  return runs
}

/** Drops a run. One still marked running (its command was interrupted) is first treated as not finished. */
export function dismissRun(deps: Deps, id: string): Promise<void> {
  return locked(deps, async () => {
    const runs = await load(deps)
    const run = runs.find((r) => r.id === id)
    if (!run) return
    if (run.state === 'running') await settle(deps, run, (await endingOf(deps, run)) ?? { state: 'unknown', message: null })
    await store(deps, runs.filter((r) => r.id !== id))
  })
}

/** The title of an unfinished create or remove of this env: nothing else may start on its folder meanwhile. */
export async function rebuildingEnv(deps: Deps, envId: string): Promise<string | null> {
  const busy = (await load(deps)).find(
    (r) => r.state === 'running' && ((r.kind === 'remove-env' && r.plan.envId === envId) || (r.kind === 'env-create' && r.plan.record?.id === envId))
  )
  return busy?.title ?? null
}
