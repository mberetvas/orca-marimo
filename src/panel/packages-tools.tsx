import { atom, Button, Callout, Collapsible, Input, plugin, read, Row, set, Spinner, Stack, Text, type OrcaNode } from 'orca'
import { changeLine } from '../core/packages'
import type { CommandPlan, PackageChange } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { isPlanPreparing } from './plan'
import { createQuery } from './query'

interface Preview {
  changes: PackageChange[]
  needsBuild?: true
}

/** What was typed in Add by name, and the last preview of it. */
const addSpec = atom<string>('packages.spec', '', { persist: 'memory' })
const previewQuery = createQuery<Preview | null>('packages.preview', null, {
  persist: 'memory',
  keepDataOnReload: false
})
const requirementsFile = atom<string>('packages.file', '', { persist: 'memory' })
const healthQuery = createQuery<string[] | null>('packages.health', null, {
  persist: 'memory',
  keepDataOnReload: false
})

const previewKey = (envId: string, spec: string) => `${envId}\0${spec}`

/** Clear env-scoped preview and health results when switching envs. */
export function resetEnvTools(): void {
  previewQuery.reset()
  healthQuery.reset()
}

async function runPreview(envId: string, onStart: () => void): Promise<void> {
  const spec = read(addSpec).trim()
  if (spec === '') return
  onStart()
  await previewQuery.run(
    // Resolving against PyPI can be slow.
    () => plugin.request('packages.preview', { envId, spec }, { timeoutMs: LONG_REQUEST_MS }),
    { key: previewKey(envId, spec) }
  )
}

async function runHealth(envId: string): Promise<void> {
  await healthQuery.run(
    async () => {
      const r = await plugin.request('packages.health', { envId })
      return r.ok ? [] : r.problems
    },
    { key: envId }
  )
}

function PreviewResult(props: { envId: string }) {
  const spec = read(addSpec).trim()
  const p = previewQuery.readFor(previewKey(props.envId, spec))
  if (p === null) return null
  if (p.loading) return <Spinner label={`Resolving ${spec}`} />
  if (p.error !== null) return <Callout tone="danger">{p.error}</Callout>
  if (p.data === null) return null
  if (p.data.needsBuild) {
    return (
      <Callout tone="warning">
        {spec} needs a package published only as source. A preview would run its build code, so there is none. Install shows the command first
        and builds it only after Confirm: do that only if you trust the package.
      </Callout>
    )
  }
  if (p.data.changes.length === 0) return <Text muted>No changes: {spec} is already installed.</Text>
  return (
    <Stack gap="xs">
      {p.data.changes.map((c) => (
        <Text key={`change-${c.name}`} size="xs">
          {changeLine(c)}
        </Text>
      ))}
    </Stack>
  )
}

/** Called as a function, not rendered as a component, so the `key`s stay on the callouts that tests and the tree find by them. */
function renderHealthResult(envId: string) {
  const h = healthQuery.readFor(envId)
  if (h === null) return null
  if (h.loading) return <Spinner label="Checking the env" />
  if (h.error !== null) {
    return (
      <Callout key="health-result" tone="danger">
        {h.error}
      </Callout>
    )
  }
  if (h.data === null) return null
  if (h.data.length === 0) {
    return (
      <Callout key="health-result" tone="success">
        No problems: every installed package is compatible.
      </Callout>
    )
  }
  return (
    <Callout key="health-result" tone="danger">
      <Stack gap="xs">
        {h.data.map((line) => (
          <Text key={line} size="xs">
            {line}
          </Text>
        ))}
      </Stack>
    </Callout>
  )
}

/** Add by name collapsible section. Called as a function so button keys stay on the buttons. */
export function renderAddByNameSection(
  envId: string,
  locked: boolean,
  waiting: boolean,
  error: OrcaNode,
  onClearError: () => void,
  requestPlan: (ask: () => Promise<CommandPlan>) => void
) {
  const spec = read(addSpec).trim()
  const current = previewQuery.read()
  const forSpec = previewQuery.readFor(previewKey(envId, spec))
  const previewed = forSpec !== null && !forSpec.loading && forSpec.data !== null && (forSpec.data.needsBuild === true || forSpec.data.changes.length > 0)
  return (
    <Collapsible title="Add by name" description="Preview and install a PyPI package" defaultOpen={false}>
      <Stack gap="sm">
        <Input
          label="Package name"
          placeholder="polars or polars>=1.0"
          value={read(addSpec)}
          onChange={(value) => set(addSpec, value)}
          onSubmit={() => (waiting ? undefined : void runPreview(envId, onClearError))}
        />
        <Row gap="sm" justify="end">
          <Button
            key="add-preview"
            variant="outline"
            size="sm"
            disabled={spec === '' || waiting || current.loading}
            onPress={() => void runPreview(envId, onClearError)}
          >
            Preview
          </Button>
          <Button
            key="add-install"
            tone="accent"
            size="sm"
            disabled={!previewed || locked || waiting || isPlanPreparing()}
            onPress={() => requestPlan(() => plugin.request('packages.planInstall', { envId, packages: [spec] }))}
          >
            Install
          </Button>
        </Row>
        <PreviewResult envId={envId} />
        {error}
      </Stack>
    </Collapsible>
  )
}

/** Install from file collapsible section. Called as a function so button keys stay on the buttons. */
export function renderInstallFromFileSection(
  envId: string,
  locked: boolean,
  error: OrcaNode,
  requestPlan: (ask: () => Promise<CommandPlan>) => void
) {
  const file = read(requirementsFile).trim()
  return (
    <Collapsible title="Install from file" description="Install from requirements.txt" defaultOpen={false}>
      <Stack gap="sm">
        <Input
          label="Requirements file"
          placeholder="/path/to/requirements.txt"
          value={read(requirementsFile)}
          onChange={(value) => set(requirementsFile, value)}
        />
        <Row gap="sm" justify="end">
          <Button
            key="file-install"
            tone="accent"
            size="sm"
            disabled={file === '' || locked || isPlanPreparing()}
            onPress={() => requestPlan(() => plugin.request('packages.planFromFile', { envId, file }))}
          >
            Install from file
          </Button>
        </Row>
        {error}
      </Stack>
    </Collapsible>
  )
}

/** Health check collapsible section. Called as a function so keys stay on the button and callout. */
export function renderHealthSection(envId: string, waiting: boolean) {
  return (
    <Collapsible title="Health" description="Run uv pip check" defaultOpen={false}>
      <Stack gap="sm">
        <Row gap="sm" align="center">
          <Button
            key="health-check"
            variant="outline"
            size="sm"
            disabled={waiting || healthQuery.read().loading}
            onPress={() => void runHealth(envId)}
          >
            Check
          </Button>
          <Text muted size="xs">
            uv pip check: are the installed packages compatible?
          </Text>
        </Row>
        {renderHealthResult(envId)}
      </Stack>
    </Collapsible>
  )
}
