// The one place a command is shown before it runs. Every task that runs a command sets
// `pendingPlan` and the panel draws it with PlanView; nothing else renders commands.
import { atom, Button, Callout, Card, CodeView, plugin, read, Row, set, Spinner, Stack } from 'orca'
import type { CommandPlan } from '../protocol'
import { errorMessage } from './query'

/** The plan on screen, or null. Memory only: a plan never survives a reload. */
export const pendingPlan = atom<CommandPlan | null>('pendingPlan', null, { persist: 'memory' })

/** What the last Confirm did: busy while it runs, then a success line or an error. */
export const planState = atom<{ busy: boolean; message: string | null; error: string | null }>(
  'plan.state',
  { busy: false, message: null, error: null },
  { persist: 'memory' }
)

/** True from a plan request until its answer: every button that asks for a plan is off meanwhile. */
const preparing = atom<boolean>('plan.preparing', false, { persist: 'memory' })
export const isPlanPreparing = (): boolean => read(preparing)
/** The number of the newest plan request; only its answer reaches the screen. */
let latest = 0

const dropPlan = (plan: CommandPlan) => void plugin.request('plan.cancel', { id: plan.id }).catch(() => {})

/**
 * Asks for a plan and puts it on screen for Confirm; a failure is thrown to the caller. An answer that a
 * newer request has overtaken is ignored, and its plan is cancelled so it does not stay in storage.
 */
export async function requestPlan(ask: () => Promise<CommandPlan>): Promise<void> {
  const mine = ++latest
  set(preparing, true)
  let plan: CommandPlan
  try {
    plan = await ask()
  } catch (e) {
    if (mine !== latest) return
    set(preparing, false)
    throw e
  }
  if (mine !== latest) {
    dropPlan(plan)
    return
  }
  set(preparing, false)
  set(planState, { busy: false, message: null, error: null })
  set(pendingPlan, plan)
}

/**
 * Confirm: runs the stored plan in a terminal of the focused workspace. A failure keeps the plan. A newer
 * plan that arrived meanwhile stays on screen, and the outcome then names the plan it belongs to.
 */
export async function confirmPlan(plan: CommandPlan, after?: (terminalId: string | null) => void): Promise<void> {
  set(planState, { busy: true, message: null, error: null })
  const onScreen = () => read(pendingPlan)?.id === plan.id
  const named = (text: string) => (onScreen() || read(pendingPlan) === null ? text : `${plan.title}: ${text}`)
  let ran: { terminalId: string | null }
  try {
    ran = await plugin.request('plan.run', { id: plan.id })
  } catch (e) {
    set(planState, { busy: false, message: null, error: named(errorMessage(e)) })
    return
  }
  const message = named(ran.terminalId === null ? 'Copied' : 'Running in terminal')
  if (onScreen()) set(pendingPlan, null)
  set(planState, { busy: false, message, error: null })
  after?.(ran.terminalId)
}

/** Cancel: drops the plan from the screen and from storage. */
export function cancelPlan(plan: CommandPlan): void {
  set(pendingPlan, null)
  set(planState, { busy: false, message: null, error: null })
  dropPlan(plan)
}

/** Shown while a plan is being prepared (a uv dry-run can take a while). */
export function PlanPending() {
  return read(preparing) ? <Spinner label="Preparing a plan" /> : null
}

/** The success or error line under the plan, drawn by the panel. */
export function PlanOutcome() {
  const { message, error } = read(planState)
  if (error !== null) return <Callout tone="danger">{error}</Callout>
  if (message !== null) return <Callout tone="success">{message}</Callout>
  return null
}

export function PlanView(props: {
  plan: CommandPlan
  onConfirm: () => void
  onCancel: () => void
  busy?: boolean
}) {
  const { plan, busy } = props
  return (
    <Card title={plan.title}>
      <Stack gap="sm">
        <CodeView code={plan.commands.join('\n')} language="shell" label="Commands" wrap />
        {plan.warnings.map((warning) => (
          <Callout key={warning} tone="warning">
            {warning}
          </Callout>
        ))}
        <Row gap="sm" justify="end">
          <Button variant="outline" disabled={busy} onPress={props.onCancel}>
            Cancel
          </Button>
          <Button tone="accent" disabled={busy} onPress={props.onConfirm}>
            Confirm
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}
