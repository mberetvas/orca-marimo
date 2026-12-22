import {
  atom,
  Box,
  Button,
  Callout,
  IconButton,
  Input,
  Link,
  plugin,
  read,
  Row,
  Select,
  Separator,
  set,
  Stack,
  Table,
  Text,
  type TableRow
} from 'orca'
import { normalizePackageName } from '../core/envs'
import type { CommandPlan, InstalledPackage, OutdatedRow } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { envChoices, isEnvGone, isEnvLocked } from './environment'
import { activeTab, selectedNotebook } from './nav'
import { loadExtras, renderExtrasSection } from './packages-extras'
import { isScanning, loadMissing, missingEnvId, missingNotebook, MissingSection } from './packages-missing'
import {
  renderAddByNameSection,
  renderHealthSection,
  renderInstallFromFileSection,
  resetEnvTools
} from './packages-tools'
import { heldByText, loadUpdates, outdatedFor, renderUpdatesSection } from './packages-updates'
import { isPlanPreparing, requestPlan } from './plan'
import { createQuery, errorMessage } from './query'

/** The env the sections below the Missing list act on; null follows the notebook's env, else `default`. */
const chosenEnv = atom<string | null>('packages.env', null, { persist: 'memory' })
const installedQuery = createQuery<InstalledPackage[]>('packages.installed', [])
/** What was typed in the Pin box. */
const pinVersion = atom<string>('packages.pin', '', { persist: 'memory' })
/** The picked row of the Installed table. */
const picked = atom<string | null>('packages.picked', null, { persist: 'memory' })

type Section = 'installed' | 'add' | 'file' | 'updates' | 'extras'
/** A refused plan, shown under the section that asked for it. */
const sectionError = atom<{ section: Section; message: string } | null>('packages.sectionError', null, {
  persist: 'memory'
})

/** The env the env sections act on. */
const targetEnv = () => read(chosenEnv) ?? missingEnvId() ?? 'default'

/** True while the running scan, not a manual choice, will decide the env: nothing may act on `default` yet. */
const envUndecided = () => read(chosenEnv) === null && read(selectedNotebook) !== null && isScanning()

/** The package whose extras are shown: the picked row of Installed, else marimo. */
const extrasDist = () => read(picked) ?? 'marimo'

/** Picks a row of Installed (or none). A typed pin version belongs to the package it was typed for. */
function pickPackage(name: string | null): void {
  if (name !== read(picked)) set(pinVersion, '')
  set(picked, name)
}

/** Forgets what was picked, typed and shown for the env the sections acted on. */
function leaveEnv(): void {
  set(picked, null)
  set(pinVersion, '')
  resetEnvTools()
  set(sectionError, null)
}

/** A chosen env that was removed or forgotten is dropped: the sections follow the notebook's env again. */
function dropGoneEnvChoice(): void {
  const chosen = read(chosenEnv)
  if (chosen === null || !isEnvGone(chosen)) return
  set(chosenEnv, null)
  leaveEnv()
}

/** A manual env choice belongs to the notebook that was picked when it was made: another notebook follows its own env. */
function forgetEnvChoiceOfOtherNotebook(): void {
  if (missingNotebook() === read(selectedNotebook)) return
  set(chosenEnv, null)
  set(pinVersion, '')
}

/**
 * Scans the picked notebook and lists the packages of the env that applies: a manual choice, else the
 * env the notebook resolved to, else `default`. The list is loaded at once when the env is already
 * known (a manual choice, or no notebook); otherwise it waits for the scan and shows loading meanwhile.
 */
export async function loadPackages(): Promise<void> {
  forgetEnvChoiceOfOtherNotebook()
  dropGoneEnvChoice()
  if (read(selectedNotebook) === null || read(chosenEnv) !== null) {
    await Promise.all([loadMissing(), loadInstalled()])
    return
  }
  installedQuery.markLoading()
  await loadMissing()
  await loadInstalled()
}

/** The packages of the target env, and which of them are outdated. */
export async function loadInstalled(): Promise<void> {
  // The scan is still running: the caller that started it loads the lists when it is done.
  if (envUndecided()) {
    installedQuery.markLoading()
    return
  }
  const envId = targetEnv()
  void loadUpdates(envId)
  void loadExtras(envId, extrasDist())
  const res = await installedQuery.run(
    async () => (await plugin.request('packages.installed', { envId })).packages,
    { key: envId }
  )
  if (res.ok) {
    const keep = read(picked)
    if (keep !== null && !res.data.some((p) => p.name === keep)) {
      pickPackage(null)
      void loadExtras(envId, 'marimo')
    }
  }
}

function chooseEnv(envId: string): void {
  set(chosenEnv, envId)
  leaveEnv()
  void loadInstalled()
}

/** Asks for a plan and shows it; a refusal lands under `section`. */
async function askPlan(section: Section, ask: () => Promise<CommandPlan>): Promise<void> {
  set(sectionError, null)
  try {
    await requestPlan(ask)
  } catch (e) {
    set(sectionError, { section, message: errorMessage(e) })
  }
}

const INSTALLED_COLUMNS = [
  { key: 'name', label: 'Package' },
  { key: 'version', label: 'Version', width: 'md' as const },
  { key: 'update', label: 'Update', width: 'lg' as const }
]

/**
 * One Installed row; an outdated package says `2.3.1 → 3.0.0` in its Update cell (a table cell is text,
 * not a Badge), and `(held back by marimo <12)` when an installed package forbids that version.
 */
const installedRow = (p: InstalledPackage, outdated: OutdatedRow[]): TableRow => {
  const newer = outdated.find((o) => normalizePackageName(o.name) === normalizePackageName(p.name))
  const held = newer?.heldBackBy ? ` (held back by ${heldByText(newer.heldBackBy)})` : ''
  return {
    key: p.name,
    cells: { name: p.name, version: p.version, update: newer ? `${newer.version} \u2192 ${newer.latest}${held}` : '' }
  }
}

/** Updates, Installed packages, Add by name, Install from file and Health, for one env. */
function EnvSections() {
  const envId = targetEnv()
  const locked = isEnvLocked(envId)
  const waiting = envUndecided()
  const cannotPlan = locked || waiting || isPlanPreparing()
  const list = installedQuery.read()
  const rows = list.key === envId ? list.data : []
  const pick = read(picked)
  const failure = read(sectionError)
  const errorOf = (section: Section) =>
    failure !== null && failure.section === section ? <Callout tone="danger">{failure.message}</Callout> : null
  const planFor = (section: Section) => (ask: () => Promise<CommandPlan>) => void askPlan(section, ask)

  return (
    <Stack gap="sm">
      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Select label="Env" value={envId} options={envChoices(envId)} onChange={chooseEnv} />
        {locked ? (
          <Stack gap="xs">
            <Text size="xs">This env is read-only: you can look and preview, not change it.</Text>
            <Link onPress={() => set(activeTab, 'environment')}>Allow changes in the Envs tab</Link>
          </Stack>
        ) : null}
        {waiting ? (
          <Text muted size="xs">
            Waiting for the notebook scan to pick the env.
          </Text>
        ) : null}
      </Box>
      {renderUpdatesSection(envId, locked, waiting, errorOf('updates'), planFor('updates'))}
      <Stack gap="xs">
        <Row gap="sm" align="center" justify="between">
          <Text weight="semibold" size="sm">
            Installed
          </Text>
          <IconButton
            icon="refresh"
            label="Refresh installed"
            tooltip="Refresh installed"
            variant="ghost"
            size="sm"
            disabled={list.loading || waiting}
            onPress={() => void loadInstalled()}
          />
        </Row>
        {list.error !== null && list.key === envId ? <Callout tone="danger">{list.error}</Callout> : null}
        {errorOf('installed')}
        <Box border background="muted" padding="sm" radius="md" gap="xs">
          <Row gap="sm" align="center" justify="between">
            <Text muted={pick === null} weight={pick !== null ? 'medium' : 'regular'} size="xs" truncate>
              {pick ?? 'Select a package to uninstall or pin'}
            </Text>
            <Button
              key="uninstall"
              variant="outline"
              tone="danger"
              size="sm"
              disabled={pick === null || cannotPlan}
              onPress={() => pick !== null && void askPlan('installed', () => plugin.request('packages.planUninstall', { envId, name: pick }))}
            >
              Uninstall
            </Button>
          </Row>
          <Row gap="sm" align="center">
            <Box grow>
              <Input
                label="Pin to version"
                labelHidden
                placeholder="Pin version, e.g. 2.3.1"
                value={read(pinVersion)}
                onChange={(value) => set(pinVersion, value)}
              />
            </Box>
            <Button
              key="pin"
              variant="outline"
              size="sm"
              disabled={pick === null || cannotPlan || read(pinVersion).trim() === ''}
              onPress={() =>
                pick !== null &&
                void askPlan('installed', () =>
                  plugin.request('updates.planPin', { envId, name: pick, version: read(pinVersion).trim() }, { timeoutMs: LONG_REQUEST_MS })
                )
              }
            >
              Pin
            </Button>
          </Row>
        </Box>
        <Table
          label="Installed packages"
          columns={INSTALLED_COLUMNS}
          rows={rows.map((r) => installedRow(r, outdatedFor(envId)))}
          loading={list.loading}
          emptyText="No packages"
          selectionMode="single"
          selected={pick !== null ? [pick] : []}
          onSelectionChange={({ keys }) => {
            const next = keys.length > 0 ? String(keys[0]) : null
            pickPackage(next)
            if (!waiting) void loadExtras(envId, next ?? 'marimo')
          }}
        />
        <Text muted size="xs">
          A command started from here runs in a terminal: refresh when it is done.
        </Text>
      </Stack>
      <Separator />
      {renderExtrasSection(envId, extrasDist(), pick !== null, locked || waiting, errorOf('extras'), planFor('extras'))}
      {renderAddByNameSection(envId, locked, waiting, errorOf('add'), () => set(sectionError, null), planFor('add'))}
      {renderInstallFromFileSection(envId, locked || waiting, errorOf('file'), planFor('file'))}
      {renderHealthSection(envId, waiting)}
    </Stack>
  )
}

export function PackagesTab() {
  return (
    <Stack gap="sm">
      <MissingSection onRescan={() => void loadPackages()} />
      <EnvSections />
    </Stack>
  )
}
