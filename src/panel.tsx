// No build step: Orca strips the types and compiles the JSX when the panel loads.
import { read, set, Stack, Tab, Tabs } from 'orca'
import { EnvironmentTab, loadEnvs, resetCreateForm, watchEnvs } from './panel/environment'
import { activeTab, validTab } from './panel/nav'
import { loadLibrary } from './panel/library'
import { loadNotebooks, NotebooksTab, watchNotebooks } from './panel/notebooks'
import { RunningTab, loadRunning, watchRunning } from './panel/running'
import { cancelPlan, confirmPlan, PlanOutcome, PlanPending, PlanView, pendingPlan, planState } from './panel/plan'
import { loadPackages, PackagesTab } from './panel/packages'
import { followRuns, noteStarted, PlanRuns } from './panel/runs'
import type { CommandPlan } from './protocol'
import { loadStatus } from './panel/status'

/** Loads again what a plan of this kind can change: when its terminal opens, and when its command has ended. */
function reloadAfter(kind: CommandPlan['kind']): void {
  void Promise.all([loadEnvs(), loadStatus()]).then(() => {
    // The packages changed, or the removed env is the one chosen on the tab on screen.
    if (read(activeTab) === 'packages') void loadPackages()
  })
  if (kind === 'copy' || kind === 'repo-add' || kind === 'git-init') {
    void loadNotebooks() // a copy adds a notebook; the setup plans change what the library controls offer
    void loadLibrary()
  }
}

const follow = () => void followRuns((ended) => new Set(ended.map((r) => r.kind)).forEach(reloadAfter))

export function setup(ctx: { subscriptions: { dispose(): void }[] }) {
  ctx.subscriptions.push(watchNotebooks(), watchEnvs(), watchRunning())
  void loadStatus()
  follow() // a command confirmed before the panel closed may still run, or have ended
  // No import scan here: the Packages tab scans the kept notebook when it is opened.
}

export default function Panel() {
  const plan = read(pendingPlan)
  return (
    <Stack gap="md">
      {plan !== null ? (
        // Every task that runs commands sets `pendingPlan`; Confirm and Cancel are shared.
        <PlanView
          plan={plan}
          busy={read(planState).busy}
          onConfirm={() =>
            void confirmPlan(plan, (terminalId) => {
              if (plan.kind === 'env-create') resetCreateForm() // the env is recorded; the form is for the next one
              if (terminalId === null) return reloadAfter(plan.kind)
              void Promise.all([loadEnvs(), loadStatus()]) // a new env is listed while it is being made
              noteStarted(plan)
              follow()
            })
          }
          onCancel={() => cancelPlan(plan)}
        />
      ) : null}
      <PlanPending />
      <PlanOutcome />
      <PlanRuns />
      <Tabs
        label="Marimo"
        value={validTab(read(activeTab))}
        onChange={(value) => {
          set(activeTab, value)
          // The last plan's outcome belongs to the tab it was made in; never cleared while a plan runs.
          if (!read(planState).busy) set(planState, { busy: false, message: null, error: null })
          // Servers and envs change outside the panel: look again whenever the tab is opened.
          if (value === 'running') void loadRunning()
          if (value === 'environment') void loadEnvs()
          if (value === 'packages') void loadPackages()
        }}
      >
        <Tab value="notebooks" label="Notebooks">
          <NotebooksTab />
        </Tab>
        <Tab value="running" label="Running">
          <RunningTab />
        </Tab>
        <Tab value="environment" label="Envs">
          <EnvironmentTab />
        </Tab>
        <Tab value="packages" label="Packages">
          <PackagesTab />
        </Tab>
      </Tabs>
    </Stack>
  )
}
