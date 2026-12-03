// The one place a command is shown before it runs. Every task that runs a command sets
// `pendingPlan` and the panel draws it with PlanView; nothing else renders commands.
import { atom, Button, Callout, Card, CodeView, plugin, read, Row, set, Stack } from 'orca'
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

/** Puts a plan on screen for Confirm; clears what the previous one left. */
export function showPlan(plan: CommandPlan): void {
  set(planState, { busy: false, message: null, error: null })
  set(pendingPlan, plan)
}

/** Confirm: runs the stored plan in a terminal of the focused workspace. A failure keeps the plan. */
export async function confirmPlan(plan: CommandPlan, after?: () => void): Promise<void> {
  set(planState, { busy: true, message: null, error: null })
  let ran: { terminalId: string | null }
  try {
    ran = await plugin.request('plan.run', { id: plan.id })
  } catch (e) {
    set(planState, { busy: false, message: null, error: errorMessage(e) })
    return
  }
  set(pendingPlan, null)
  set(planState, { busy: false, message: ran.terminalId === null ? 'Copied' : 'Running in terminal', error: null })
  after?.()
}

/** Cancel: drops the plan from the screen and from storage. */
export function cancelPlan(plan: CommandPlan): void {
  set(pendingPlan, null)
  set(planState, { busy: false, message: null, error: null })
  void plugin.request('plan.cancel', { id: plan.id }).catch(() => {})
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
