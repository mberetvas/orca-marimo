import { Badge, Box, Button, Callout, IconButton, plugin, Row, Spinner, Text, type OrcaNode } from 'orca'
import { normalizePackageName } from '../core/envs'
import type { CommandPlan, OutdatedRow } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { shortPath } from './paths'
import { isPlanPreparing } from './plan'
import { createQuery } from './query'

interface UpdatesData {
  outdated: OutdatedRow[]
  marimo: { installed: string; latest: string | null }
  olderNotebooks: string[]
  /** When the undo snapshot of the last upgrade was taken; null without one. */
  snapshot: number | null
}

const EMPTY_UPDATES: UpdatesData = {
  outdated: [],
  marimo: { installed: '', latest: null },
  olderNotebooks: [],
  snapshot: null
}

const updatesQuery = createQuery<UpdatesData>('packages.updates', EMPTY_UPDATES)

/** `marimo (<12)` -> `marimo <12`: the dependent and what it needs, for a sentence. */
export const heldByText = (heldBackBy: string): string => heldBackBy.replace(/ \((.*?)\)(?=,|$)/g, ' $1')

/** Which packages of `envId` have a newer release (asks PyPI, so it can take a while). */
export async function loadUpdates(envId: string): Promise<void> {
  await updatesQuery.run(
    async () => {
      const r = await plugin.request('updates.list', { envId }, { timeoutMs: LONG_REQUEST_MS })
      return {
        outdated: r.outdated,
        marimo: r.marimo,
        olderNotebooks: r.olderNotebooks,
        snapshot: r.snapshot?.at ?? null
      }
    },
    { key: envId }
  )
}

/** Outdated rows for `envId`, or empty when not loaded for that env. */
export const outdatedFor = (envId: string): OutdatedRow[] => updatesQuery.readFor(envId)?.data.outdated ?? []

/** marimo first, then what else is outdated, and Undo: the env's updates. Called as a function so the keys stay on the buttons. */
export function renderUpdatesSection(
  envId: string,
  locked: boolean,
  waiting: boolean,
  error: OrcaNode,
  requestPlan: (ask: () => Promise<CommandPlan>) => void
) {
  const mine = updatesQuery.readFor(envId)
  const outdated = mine?.data.outdated ?? []
  const marimo = mine?.data.marimo ?? EMPTY_UPDATES.marimo
  const marimoOutdated = outdated.some((o) => normalizePackageName(o.name) === 'marimo')
  const older = mine?.data.olderNotebooks ?? []
  // Updating a held-back package would break the installed package that forbids it: "Update all" skips those.
  const heldBack = outdated.filter((o) => o.heldBackBy !== null)
  const updatable = outdated.filter((o) => o.heldBackBy === null)
  const cannotPlan = locked || waiting || isPlanPreparing()
  const plan = (names: string[]) =>
    requestPlan(() => plugin.request('updates.planUpgrade', { envId, names }, { timeoutMs: LONG_REQUEST_MS }))
  return (
    <Box border background="card" padding="sm" radius="md" gap="sm">
      <Row gap="sm" align="center" justify="between">
        <Row gap="xs" align="center">
          <Text weight="semibold" size="sm">
            Updates
          </Text>
          {mine?.loading ?? true ? <Spinner label="Checking PyPI" /> : null}
        </Row>
        <IconButton
          icon="refresh"
          label="Check for updates"
          tooltip="Check for updates"
          variant="ghost"
          size="sm"
          disabled={waiting || (mine?.loading ?? false)}
          onPress={() => void loadUpdates(envId)}
        />
      </Row>
      {mine?.error != null ? <Callout tone="danger">{mine.error}</Callout> : null}
      {marimo.installed !== '' ? (
        <Row gap="sm" align="center" justify="between" wrap>
          <Row gap="xs" align="center" wrap>
            <Text weight="medium">marimo {marimo.installed}</Text>
            {marimoOutdated && marimo.latest !== null ? (
              <Badge key="marimo-badge" tone="warning">
                {`${marimo.installed} \u2192 ${marimo.latest}`}
              </Badge>
            ) : (
              <Text muted size="xs">
                up to date
              </Text>
            )}
          </Row>
          {marimoOutdated ? (
            <Button key="update-marimo" tone="accent" size="sm" disabled={cannotPlan} onPress={() => plan(['marimo'])}>
              Update marimo
            </Button>
          ) : null}
        </Row>
      ) : null}
      {marimoOutdated && older.length > 0 ? (
        <Text key="older-notebooks" muted size="xs">
          Made with an older marimo, so an update can rewrite them on next save: {older.map(shortPath).join(', ')}
        </Text>
      ) : null}
      <Row gap="xs" align="center" wrap>
        <Button
          key="update-all"
          variant="outline"
          size="sm"
          disabled={cannotPlan || updatable.length === 0}
          onPress={() => plan(updatable.map((o) => o.name))}
        >
          {updatable.length > 0 ? `Update all outdated (${updatable.length})` : 'Update all outdated'}
        </Button>
        {mine?.data.snapshot != null ? (
          <Button
            key="undo"
            variant="outline"
            size="sm"
            disabled={cannotPlan}
            onPress={() => requestPlan(() => plugin.request('updates.planUndo', { envId }))}
          >
            Undo last update
          </Button>
        ) : null}
      </Row>
      {heldBack.length > 0 ? (
        <Text key="held-back-note" muted size="xs">
          Skipped {heldBack.length} held back by an installed package:{' '}
          {heldBack.map((o) => `${o.name} (${heldByText(o.heldBackBy!)})`).join(', ')}
        </Text>
      ) : null}
      {outdated.length === 0 && mine !== null && !mine.loading && mine.error === null ? (
        <Text muted size="xs">
          Every package is up to date.
        </Text>
      ) : null}
      {error}
    </Box>
  )
}
