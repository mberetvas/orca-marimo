import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  IconButton,
  Input,
  Link,
  plugin,
  read,
  Row,
  set,
  Skeleton,
  Stack,
  Text
} from 'orca'
import type { MissingPackage } from '../protocol'
import { isEnvLocked } from './environment'
import { activeTab, selectedNotebook } from './nav'
import { baseName } from './paths'
import { isPlanPreparing, requestPlan } from './plan'
import { createQuery, errorMessage } from './query'

interface MissingData {
  envId: string | null
  mode: 'sandbox' | 'env'
  missing: MissingPackage[]
}

const EMPTY_MISSING: MissingData = { envId: null, mode: 'env', missing: [] }

const missingQuery = createQuery<MissingData>('packages.loaded', EMPTY_MISSING)
/** What the user typed in each row's package box, by module; a module not listed shows its guess. */
const edits = atom<Record<string, string>>('packages.edits', {}, { persist: 'memory' })
/** The last Install click's error (a plan that was refused). */
const actionError = atom<string | null>('packages.actionError', null, { persist: 'memory' })

/** The notebook the current missing-packages result belongs to, or null. */
export const missingNotebook = (): string | null => missingQuery.read().key

/** The env resolved for the scanned notebook, or null. */
export const missingEnvId = (): string | null => missingQuery.read().data.envId

/** True while a scan is running. */
export const isScanning = (): boolean => missingQuery.read().loading

/** Scans the picked notebook's imports. Importing them can be slow, hence the long timeout. */
export async function loadMissing(): Promise<void> {
  const notebook = read(selectedNotebook)
  const before = missingQuery.read()
  // Edited guesses survive a rescan and a tab switch; they go with a different notebook or env.
  if (before.key !== notebook) set(edits, {})
  set(actionError, null)
  if (notebook === null) {
    missingQuery.reset()
    return
  }
  const res = await missingQuery.run(
    async () => {
      const r = await plugin.request('packages.missing', { notebook }, { timeoutMs: 90000 })
      return { envId: r.envId, mode: r.mode, missing: r.missing }
    },
    { key: notebook }
  )
  if (res.ok && before.key === notebook && before.data.envId !== res.data.envId) {
    set(edits, {})
  }
}

const typed = (m: MissingPackage) => read(edits)[m.module] ?? m.guess

/** The PyPI page of the name in the box, so the link checks what would be installed. Extras and version specifiers are not part of the page's name. */
const pypiOf = (m: MissingPackage) => {
  const name = /^[A-Za-z0-9._-]+/.exec(typed(m).trim())?.[0]
  return name === undefined ? m.pypi : `https://pypi.org/project/${encodeURIComponent(name)}/`
}

/** The packages "Install all" takes: every required import with a name to install, each name once. */
const requiredNames = (missing: MissingPackage[]): string[] => [
  ...new Set(missing.filter((m) => !m.optional).map((m) => typed(m).trim()).filter((n) => n !== ''))
]

async function install(packages: string[]): Promise<void> {
  const state = missingQuery.read()
  // The rows belong to the scanned notebook: nothing is installed for them once another one is selected.
  if (state.key === null || state.key !== read(selectedNotebook) || state.data.envId === null) return
  set(actionError, null)
  try {
    const { key: notebook, data } = state
    await requestPlan(() =>
      data.mode === 'sandbox'
        ? plugin.request('packages.planInlineDep', { notebook, packages })
        : plugin.request('packages.planInstall', { envId: data.envId!, packages })
    )
  } catch (e) {
    set(actionError, errorMessage(e))
  }
}

const where = (m: MissingPackage) => {
  const lines = m.locations.map((l) => l.line)
  return `${lines.length > 1 ? 'lines' : 'line'} ${lines.join(', ')}`
}

function MissingRow(props: { m: MissingPackage; locked: boolean }) {
  const { m, locked } = props
  const id = m.module
  return (
    <Box border padding="sm" radius="sm" gap="xs" key={id}>
      <Row gap="sm" align="center" justify="between" wrap>
        <Row gap="xs" align="center" wrap>
          <Text weight="medium">{m.module}</Text>
          <Badge key={`state-${id}`} tone={m.optional ? 'neutral' : 'danger'}>
            {m.optional ? 'optional?' : 'missing'}
          </Badge>
        </Row>
        <Text muted size="xs" key={`where-${id}`}>
          {where(m)}
        </Text>
      </Row>
      <Row gap="sm" align="center">
        <Box grow>
          <Input
            label={`Package for ${m.module}`}
            labelHidden
            value={typed(m)}
            onChange={(value) => set(edits, { ...read(edits), [m.module]: value })}
          />
        </Box>
        <Button
          key={`install-${id}`}
          tone="accent"
          size="sm"
          disabled={locked || isPlanPreparing() || typed(m).trim() === ''}
          onPress={() => void install([typed(m)])}
        >
          Install
        </Button>
      </Row>
      <Row gap="sm" align="center" justify="between" wrap>
        {m.hint !== undefined ? (
          <Text muted size="xs" key={`hint-${id}`}>
            {m.hint}
          </Text>
        ) : (
          <Text muted size="xs">
            PyPI package name
          </Text>
        )}
        <Link key={`pypi-${id}`} href={pypiOf(m)}>
          PyPI
        </Link>
      </Row>
    </Box>
  )
}

export function MissingSection(props: { onRescan: () => void }) {
  const state = missingQuery.read()
  const notebook = read(selectedNotebook)
  // A result of another notebook's scan is never shown under this one's name.
  const current = state.key === notebook
  const { envId, mode, missing } = current ? state.data : EMPTY_MISSING
  const scanError = current ? state.error : null
  const error = current ? read(actionError) : null
  // A sandbox installs into the notebook's own script, so no env lock applies to it.
  const locked = mode === 'env' && envId !== null && isEnvLocked(envId)
  const all = requiredNames(missing)
  if (notebook === null) {
    return (
      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Text weight="semibold" size="sm">
          Missing
        </Text>
        <Text muted size="xs">
          Select a notebook in the Notebooks tab to see its missing packages.
        </Text>
      </Box>
    )
  }
  return (
    <Box border background="card" padding="sm" radius="md" gap="sm">
      <Row gap="sm" align="center" justify="between">
        <Row gap="xs" align="center">
          <Text weight="semibold" size="sm">
            Missing
          </Text>
          <Text muted size="xs" truncate>
            {baseName(notebook)}
          </Text>
        </Row>
        <IconButton
          icon="refresh"
          label="Rescan"
          tooltip="Rescan"
          variant="ghost"
          size="sm"
          disabled={state.loading}
          onPress={props.onRescan}
        />
      </Row>
      {scanError !== null ? <Callout tone="danger">{scanError}</Callout> : null}
      {error !== null ? <Callout tone="danger">{error}</Callout> : null}
      {state.loading && missing.length === 0 && scanError === null ? (
        <Skeleton shape="text" lines={3} label="Scanning imports" />
      ) : null}
      {!current && !state.loading ? (
        <Text muted size="xs">
          Not scanned yet: press Rescan.
        </Text>
      ) : null}
      {locked ? (
        <Stack gap="xs">
          <Row gap="sm" align="center">
            <Badge tone="warning">locked</Badge>
            <Text size="xs">This env is read-only.</Text>
          </Row>
          <Link onPress={() => set(activeTab, 'environment')}>Allow changes in the Envs tab</Link>
        </Stack>
      ) : null}
      {mode === 'sandbox' && missing.length > 0 ? (
        <Text muted size="xs">
          This notebook has inline dependencies: Install adds the package to the notebook file.
        </Text>
      ) : null}
      {all.length > 1 ? (
        <Row gap="sm" align="center" justify="between" wrap>
          <Text muted size="xs">
            {missing.some((m) => m.optional) ? 'Check the names first. Optional imports are left out.' : 'Check the names first.'}
          </Text>
          <Button
            key="install-all"
            tone="accent"
            size="sm"
            disabled={locked || state.loading || isPlanPreparing()}
            onPress={() => void install(all)}
          >
            {`Install all (${all.length})`}
          </Button>
        </Row>
      ) : null}
      {missing.map((m) => (
        <MissingRow key={m.module} m={m} locked={locked} />
      ))}
      {!state.loading && scanError === null && current && missing.length === 0 ? (
        <Text muted size="xs">
          Nothing is missing: every import resolves in this env.
        </Text>
      ) : null}
    </Box>
  )
}
