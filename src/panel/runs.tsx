// Confirmed plans whose command runs (or ran) in a terminal: what is still going, and how the others ended.
import { atom, Button, Callout, plugin, read, Row, set, Spinner, Stack, Text } from 'orca'
import type { PlanRun } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { planState } from './plan'

const runs = atom<PlanRun[]>('plan.runs', [], { persist: 'memory' })
/** One waiting loop at a time; each round is one request the worker holds for up to 90 s. */
let following = false
const MAX_ROUNDS = 200

const isRunning = (r: PlanRun) => r.state === 'running'

/** Shows the runs and waits for the ones still going; `onEnded` gets the plans that ended since the last look. */
export async function followRuns(onEnded: (ended: PlanRun[]) => void): Promise<void> {
  if (following) return
  following = true
  /** Runs an answer left out once: started while it was on its way. Left out twice, they are gone. */
  let missed: string[] = []
  try {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const before = read(runs)
      const answer = (await plugin.request('plan.wait', {}, { timeoutMs: LONG_REQUEST_MS })).runs
      const late = read(runs).filter((r) => isRunning(r) && !missed.includes(r.id) && !answer.some((a) => a.id === r.id))
      missed = late.map((r) => r.id)
      const next = [...answer, ...late]
      set(runs, next)
      const ended = next.filter((r) => !isRunning(r) && before.some((b) => b.id === r.id && isRunning(b)))
      if (ended.length > 0) {
        // "Running in terminal" is no longer true; an error or a newer plan's state stays.
        const state = read(planState)
        if (!state.busy && state.error === null) set(planState, { ...state, message: null })
        onEnded(ended)
      }
      if (!next.some(isRunning)) return
    }
  } catch {
    // The panel is closing, or the worker restarted: the next plan or panel start asks again.
  } finally {
    following = false
  }
}

/** A plan that was just confirmed: listed as running at once, so its end is noticed however fast it is. */
export function noteStarted(run: Pick<PlanRun, 'id' | 'title' | 'kind'>): void {
  set(runs, [...read(runs).filter((r) => r.id !== run.id), { ...run, state: 'running', message: null }])
}

async function dismiss(run: PlanRun): Promise<void> {
  set(runs, read(runs).filter((r) => r.id !== run.id))
  await plugin.request('plan.dismiss', { id: run.id }).catch(() => {})
}

const TONES = { ok: 'success', conflicts: 'warning', failed: 'danger', unknown: 'warning' } as const

export function PlanRuns() {
  const list = read(runs)
  if (list.length === 0) return null
  return (
    <Stack gap="xs">
      {list.map((run) => {
        const button = (label: string) => (
          <Button key={`dismiss-${run.id}`} variant="ghost" size="sm" onPress={() => void dismiss(run)}>
            {label}
          </Button>
        )
        if (run.state === 'running') {
          return (
            <Row key={run.id} gap="sm" align="center" justify="between">
              <Spinner label={`${run.title}: running in its terminal`} />
              {button('Stop waiting')}
            </Row>
          )
        }
        return (
          <Callout key={run.id} tone={TONES[run.state]}>
            <Row gap="sm" align="center" justify="between">
              <Text>{`${run.title}: ${run.message ?? (run.state === 'ok' ? 'done' : 'not known to have finished')}`}</Text>
              {button('Dismiss')}
            </Row>
          </Callout>
        )
      })}
    </Stack>
  )
}
