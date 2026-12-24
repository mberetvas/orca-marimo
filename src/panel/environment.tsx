import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  IconButton,
  Input,
  on,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Skeleton,
  Stack,
  Switch,
  Text,
  type Disposable
} from 'orca'
import { canModify } from '../core/envs'
import type { EnvRecord, VenvSuggestion } from '../protocol'
import { isPlanPreparing, planState, requestPlan } from './plan'
import { createQuery, errorMessage } from './query'
import { loadStatus, setStatusEnv, StatusSection } from './status'

/**
 * `stored` is false only for the virtual default env; `removable` is false for a plugin env whose folder cannot be
 * removed (it is forgotten instead). An older worker that leaves either out means true.
 */
type EnvRow = EnvRecord & { marimoVersion: string | null; stored?: boolean; removable?: boolean }
interface EnvsData {
  envs: EnvRow[]
  projectEnv: string | null
  projectId: string | null
  /** The focused workspace's own env, which wins over the project's. */
  workspaceEnv: string | null
  workspaceId: string | null
  suggestion: VenvSuggestion | null
}
const EMPTY_ENVS: EnvsData = { envs: [], projectEnv: null, projectId: null, workspaceEnv: null, workspaceId: null, suggestion: null }

const envsQuery = createQuery<EnvsData>('envs.loaded', EMPTY_ENVS, { initialLoading: true })
interface Form {
  name: string
  python: string
  packages: string
  existing: string
  error: string | null
  /** An env action (plan a removal, forget) is waiting for the worker. */
  busy: boolean
  /** The existing env whose Forget is waiting for the second press, or null. */
  forgetting: string | null
}
const FORM_START: Form = {
  name: 'default',
  python: '',
  packages: '',
  existing: '',
  error: null,
  busy: false,
  forgetting: null
}
const form = atom<Form>('envs.form', FORM_START)
/** User toggle override for Create env; null auto-opens only when no stored env exists yet. */
const createOpen = atom<boolean | null>('envs.createOpen', null, { persist: 'memory' })
/** The Select value for "no env chosen": an env id can never start with `-`. */
const NONE = '-none'

/** The env the focused workspace's notebooks use: its own, else its project's; null is the default env. */
function usedEnv({ envs, projectEnv, workspaceEnv }: EnvsData): string | null {
  const id = workspaceEnv ?? projectEnv
  return envs.some((e) => e.id === id) ? id : null
}

export async function loadEnvs(focusChanged = false): Promise<void> {
  const res = await envsQuery.run(async () => {
    const current = await plugin.request('workspace.current', {}).catch(() => ({ projectId: null, workspaceId: null }))
    const r = await plugin.request('envs.list', { projectId: current.projectId, workspaceId: current.workspaceId })
    return {
      envs: r.envs,
      projectEnv: r.projectEnv,
      projectId: current.projectId,
      workspaceEnv: r.workspaceEnv ?? null,
      workspaceId: current.workspaceId,
      suggestion: r.suggestion ?? null
    }
  })
  if (res.ok) {
    setStatusEnv(usedEnv(res.data), focusChanged)
  }
}

/** Loads the envs now and again whenever the focused workspace (so the project) changes; the checklist too. */
export function watchEnvs(): Disposable {
  void loadEnvs()
  return on('workspace.changed', () => void loadEnvs(true))
}

/** True when the env exists in the loaded list and is locked; an env not listed (yet) is not called locked. */
export function isEnvLocked(envId: string): boolean {
  const env = envsQuery.read().data.envs.find((e) => e.id === envId)
  return env !== undefined && !canModify(env)
}

/** True when a loaded list (never empty: it holds the default env) no longer has the env. */
export function isEnvGone(envId: string): boolean {
  const { envs } = envsQuery.read().data
  return envs.length > 0 && !envs.some((e) => e.id === envId)
}

/** Back to the start values for the create inputs, after a create plan was confirmed. */
export function resetCreateForm(): void {
  const { name, python, packages } = FORM_START
  set(form, { ...read(form), name, python, packages })
}

/** The envs for a Select: the loaded ones, plus `ensure` when the list does not hold it (yet). */
export function envChoices(ensure: string): { value: string; label: string }[] {
  const options = envsQuery.read().data.envs.map((e) => ({ value: e.id, label: e.name }))
  return options.some((o) => o.value === ensure) ? options : [...options, { value: ensure, label: ensure }]
}

const patchForm = (patch: Partial<Form>) => set(form, { ...read(form), ...patch })

async function act(run: () => Promise<unknown>): Promise<void> {
  patchForm({ error: null })
  try {
    await run()
  } catch (e) {
    patchForm({ error: errorMessage(e) })
  }
}

/** Like `act`, and Remove / Forget stay off until it is done. */
async function actBusy(run: () => Promise<unknown>): Promise<void> {
  patchForm({ busy: true })
  try {
    await act(run)
  } finally {
    patchForm({ busy: false })
  }
}

/** Remove (a plugin env): shows the `rm -rf` plan; Confirm runs it, and the panel then reloads the envs and checklist. */
const planRemove = (envId: string) =>
  actBusy(async () => {
    patchForm({ forgetting: null })
    await requestPlan(() => plugin.request('envs.planRemove', { envId }))
  })

/** Forget (an env the plugin did not create), after the confirm step: no command runs, the folder stays. */
const forget = (envId: string) =>
  actBusy(async () => {
    patchForm({ forgetting: null })
    await plugin.request('envs.forget', { envId })
    await Promise.all([loadEnvs(), loadStatus()])
  })

const planCreate = () =>
  act(async () => {
    const { name, python, packages } = read(form)
    await requestPlan(() =>
      plugin.request('envs.planCreate', {
        name: name.trim(),
        ...(python.trim() !== '' ? { python: python.trim() } : {}),
        packages: packages.split(/[,\s]+/).filter((p) => p !== '')
      })
    )
  })

const addExisting = () =>
  act(async () => {
    await plugin.request('envs.addExisting', { path: read(form).existing })
    patchForm({ existing: '' })
    await loadEnvs()
  })

const setAllow = (id: string, allow: boolean) =>
  act(async () => {
    await plugin.request('envs.setAllowChanges', { id, allow })
    await loadEnvs()
  })

const chooseEnv = (projectId: string, value: string) =>
  act(async () => {
    await plugin.request('envs.chooseForProject', { projectId, envId: value === NONE ? null : value })
    await loadEnvs()
  })

const useVenv = (workspaceId: string) =>
  actBusy(async () => {
    await plugin.request('envs.useVenv', { workspaceId })
    await loadEnvs()
  })

const clearWorkspaceEnv = (workspaceId: string) =>
  actBusy(async () => {
    await plugin.request('envs.clearForWorkspace', { workspaceId })
    await loadEnvs()
  })

/** Offers the workspace's own `.venv`. `whenUnset`: only while its notebooks would run in the default env. */
export function VenvOffer(props: { whenUnset?: boolean } = {}) {
  const data = envsQuery.read().data
  const { suggestion } = data
  if (suggestion === null) return null
  if (props.whenUnset && (!suggestion.hasMarimo || usedEnv(data) !== null)) return null
  const { error, busy } = read(form)
  return (
    <Callout tone="neutral">
      <Stack gap="xs">
        <Text>
          {suggestion.hasMarimo
            ? 'This workspace has a .venv with marimo. Run its notebooks in it?'
            : 'This workspace has a .venv, but marimo is not installed in it. Add marimo to the project to use it here.'}
        </Text>
        <Text muted size="xs" truncate>
          {suggestion.path}
        </Text>
        {suggestion.hasMarimo ? (
          <Row gap="sm" align="center" justify="between" wrap>
            <Text muted size="xs">
              For this workspace only. It stays locked until you allow changes.
            </Text>
            <Button key="use-venv" size="sm" disabled={busy} onPress={() => void useVenv(suggestion.workspaceId)}>
              Use .venv
            </Button>
          </Row>
        ) : null}
        {props.whenUnset && error !== null ? <Text tone="danger">{error}</Text> : null}
      </Stack>
    </Callout>
  )
}

function envLine(env: EnvRow, busy: boolean, forgetting: string | null) {
  const stored = env.stored !== false
  const removable = env.kind === 'plugin' && stored && env.removable !== false
  // A plugin env that cannot be removed (folder missing or elsewhere) would be a dead row: it can be forgotten.
  const stranded = env.kind === 'plugin' && stored && !removable
  const forgettable = env.kind !== 'plugin' || stranded
  return (
    <Box border background="card" padding="sm" radius="md" gap="xs" key={env.id}>
      <Row gap="sm" align="center" justify="between">
        <Row gap="xs" align="center" wrap>
          <Text weight="semibold">{env.name}</Text>
          <Badge>{env.kind}</Badge>
          {!canModify(env) ? (
            <Badge key={`locked-${env.id}`} tone="warning">
              locked
            </Badge>
          ) : null}
        </Row>
        {removable ? (
          <Button
            key={`remove-${env.id}`}
            tone="danger"
            variant="outline"
            size="sm"
            icon="delete"
            disabled={busy || isPlanPreparing()}
            onPress={() => void planRemove(env.id)}
          >
            Remove
          </Button>
        ) : null}
        {forgettable ? (
          <Button
            key={`forget-${env.id}`}
            variant="outline"
            size="sm"
            disabled={busy || forgetting === env.id}
            onPress={() => patchForm({ forgetting: env.id, error: null })}
          >
            Forget
          </Button>
        ) : null}
      </Row>
      <Row gap="sm" align="center" wrap>
        <Text muted size="xs" key={`version-${env.id}`}>
          {env.marimoVersion !== null ? `marimo ${env.marimoVersion}` : 'marimo missing'}
        </Text>
        <Text muted size="xs" truncate>
          {env.path}
        </Text>
      </Row>
      {env.kind !== 'plugin' ? (
        <Switch
          key={`allow-${env.id}`}
          label="Allow changes"
          checked={env.allowChanges}
          onChange={(checked) => void setAllow(env.id, checked)}
        />
      ) : null}
      {forgetting === env.id ? (
        <Callout tone="warning">
          <Stack gap="sm">
            <Text>Removes it from the plugin. The folder stays.</Text>
            {stranded ? <Text muted>Its folder is missing or outside the env folder.</Text> : null}
            <Row gap="sm" justify="end">
              <Button key="forget-cancel" variant="outline" size="sm" disabled={busy} onPress={() => patchForm({ forgetting: null })}>
                Cancel
              </Button>
              <Button key="forget-confirm" tone="danger" size="sm" disabled={busy} onPress={() => void forget(env.id)}>
                Forget env
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}
    </Box>
  )
}

export function EnvironmentTab() {
  const state = envsQuery.read()
  const { envs, projectEnv, projectId, workspaceEnv, workspaceId } = state.data
  const own = envs.find((e) => e.id === workspaceEnv) ?? null
  const used = usedEnv(state.data)
  const f = read(form)
  const options = [
    { value: NONE, label: 'None (default env, marimo only)' },
    ...envs.map((e) => ({ value: e.id, label: e.name }))
  ]
  const chosen = envs.some((e) => e.id === projectEnv) ? (projectEnv ?? NONE) : NONE
  const hasStoredEnv = envs.some((e) => e.stored !== false)
  return (
    <Stack gap="sm">
      <Row gap="sm" align="center" justify="between">
        <Text muted size="xs">
          uv environments
        </Text>
        <IconButton
          icon="refresh"
          label="Refresh envs"
          tooltip="Refresh"
          variant="ghost"
          size="sm"
          disabled={state.loading}
          onPress={() => void loadEnvs()}
        />
      </Row>
      {state.error !== null ? <Callout tone="danger">{state.error}</Callout> : null}
      {f.error !== null ? <Callout tone="danger">{f.error}</Callout> : null}
      {state.loading && envs.length === 0 && state.error === null ? (
        <Skeleton shape="text" lines={3} label="Loading envs" />
      ) : null}
      <Stack gap="xs">
        {envs.map((env) => envLine(env, f.busy || read(planState).busy, f.forgetting))}
      </Stack>
      <VenvOffer />
      <Box border background="card" padding="sm" radius="md" gap="sm">
        {own !== null && workspaceId !== null ? (
          <Row gap="sm" align="center" justify="between" wrap>
            <Text size="xs">{`This workspace uses ${own.name}, not the project's env.`}</Text>
            <Button key="clear-workspace-env" variant="outline" size="sm" disabled={f.busy} onPress={() => void clearWorkspaceEnv(workspaceId)}>
              Use the project's env
            </Button>
          </Row>
        ) : null}
        <Select
          label="Env for this project"
          value={chosen}
          options={options}
          disabled={projectId === null}
          onChange={(value) => projectId !== null && void chooseEnv(projectId, value)}
        />
      </Box>
      <StatusSection envName={envs.find((e) => e.id === used)?.name ?? 'default'} />
      <Separator />
      <Collapsible
        title="Create env"
        description="New uv environment with marimo"
        open={read(createOpen) ?? (!state.loading && !hasStoredEnv)}
        onChange={(next) => set(createOpen, next)}
      >
        <Stack gap="sm">
          <Input label="Env name" value={f.name} onChange={(name) => patchForm({ name })} />
          <Input
            label="Python version"
            placeholder="3.12 (optional)"
            value={f.python}
            onChange={(python) => patchForm({ python })}
          />
          <Input
            label="Extra packages"
            placeholder="polars, pandas (optional)"
            value={f.packages}
            onChange={(packages) => patchForm({ packages })}
          />
          <Row gap="sm" justify="end">
            <Button tone="accent" size="sm" icon="add" disabled={isPlanPreparing()} onPress={() => void planCreate()}>
              Plan create
            </Button>
          </Row>
        </Stack>
      </Collapsible>
      <Collapsible title="Use an existing env" description="Attach a folder with bin/marimo" defaultOpen={false}>
        <Stack gap="sm">
          <Text muted size="xs">
            A folder with bin/marimo, such as a project venv. It stays locked until you allow changes.
          </Text>
          <Input
            label="Existing env folder"
            placeholder="/path/to/.venv"
            value={f.existing}
            onChange={(existing) => patchForm({ existing })}
          />
          <Row gap="sm" justify="end">
            <Button variant="outline" size="sm" icon="folder" disabled={f.existing.trim() === ''} onPress={() => void addExisting()}>
              Add existing env
            </Button>
          </Row>
        </Stack>
      </Collapsible>
    </Stack>
  )
}
