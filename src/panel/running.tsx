import {
  atom,
  Box,
  Button,
  Callout,
  EmptyState,
  IconButton,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Table,
  Text,
  type Disposable,
  type TableRow
} from 'orca'
import type { PairAgent, RuntimeRow } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { OpenInSelect } from './open-in'
import { baseName } from './paths'
import { createQuery, errorMessage } from './query'

/** The last Open or Stop: `busy` is set while its request runs. */
interface Action {
  busy: 'open' | 'stop' | 'pair' | null
  error: string | null
  /** What the last action did, when nothing else shows it. */
  note?: string
}

export const FOREIGN_TEXT = 'running, cannot open (no token)'

const COLUMNS = [
  { key: 'notebook', label: 'Notebook' },
  { key: 'port', label: 'Port', width: 'xs' as const },
  { key: 'state', label: 'State', width: 'md' as const }
]

const runningQuery = createQuery<RuntimeRow[]>('running.loaded', [], { initialLoading: true })
/** The picked row's port. */
const selected = atom<number | null>('running.selected', null, { persist: 'memory' })
const action = atom<Action>('running.action', { busy: null, error: null }, { persist: 'memory' })

/** The agent "Pair" starts, kept across reloads. */
const pairAgent = atom<PairAgent>('running.pairAgent', 'claude', { persist: 'plugin' })
const AGENTS: { value: PairAgent; label: string }[] = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'opencode', label: 'OpenCode' },
  { value: 'antigravity', label: 'Antigravity' }
]
const agentLabel = (agent: PairAgent) => AGENTS.find((a) => a.value === agent)?.label ?? agent

export function runtimeRowOf(r: RuntimeRow): TableRow {
  return {
    key: String(r.port),
    cells: {
      notebook: r.notebook !== null ? baseName(r.notebook) : 'unknown notebook',
      port: r.port,
      // A table cell is a primitive, so the foreign row's explanation is its state text.
      state: r.owned ? r.state : FOREIGN_TEXT
    }
  }
}

export async function loadRunning(): Promise<void> {
  const res = await runningQuery.run(async () => (await plugin.request('runtimes.list', {})).rows)
  // A row that left the list takes its selection with it: a later server on the same port is not it.
  if (res.ok && !res.data.some((r) => r.port === read(selected))) set(selected, null)
}

/** Loads the list now and again whenever the focused workspace changes. */
export function watchRunning(): Disposable {
  void loadRunning()
  return on('workspace.changed', () => void loadRunning())
}

async function act(kind: 'open' | 'stop' | 'pair', row: RuntimeRow): Promise<void> {
  if (read(action).busy !== null) return
  set(action, { busy: kind, error: null })
  try {
    // A reopen can wait on `orca tab create` (up to 60 s); stop is quick and keeps the default.
    if (kind === 'open') await plugin.request('runtime.reopen', { port: row.port }, { timeoutMs: LONG_REQUEST_MS })
    else if (kind === 'stop') await plugin.request('runtime.stop', { port: row.port })
    const agent = read(pairAgent)
    if (kind === 'pair') await plugin.request('runtime.pair', { port: row.port, agent })
    set(action, {
      busy: null,
      error: null,
      ...(kind === 'pair' ? { note: `${agentLabel(agent)} is starting in a new terminal of the notebook's workspace.` } : {})
    })
    if (kind === 'stop') {
      set(selected, null)
      await loadRunning()
    }
  } catch (e) {
    set(action, { busy: null, error: errorMessage(e) })
    // The server can have died outside the panel: the worker then drops its record, so the row goes too.
    await loadRunning()
  }
}

export function RunningTab() {
  const state = runningQuery.read()
  const rows = state.data
  const pick = read(selected)
  const picked = rows.find((r) => r.port === pick) ?? null
  const { busy, error, note } = read(action)
  return (
    <Stack gap="sm">
      <Row gap="sm" align="center" justify="between">
        <Text muted size="xs">
          marimo servers running on this computer
        </Text>
        <IconButton
          icon="refresh"
          label="Refresh"
          tooltip="Refresh"
          variant="ghost"
          size="sm"
          disabled={state.loading}
          onPress={() => void loadRunning()}
        />
      </Row>
      {state.error !== null ? <Callout tone="danger">{state.error}</Callout> : null}
      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Text muted={picked === null} weight={picked !== null ? 'medium' : 'regular'} size="xs" truncate>
          {picked
            ? picked.owned
              ? `Port ${picked.port}`
              : FOREIGN_TEXT
            : 'Select a server, or double-click a row to open it'}
        </Text>
        <Row gap="sm" align="center" justify="between" wrap>
          <Row gap="xs" align="center">
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              icon="open-external"
              disabled={picked === null || !picked.owned || busy !== null}
              onPress={() => (picked ? void act('open', picked) : undefined)}
            >
              Open
            </Button>
            <Button
              variant="outline"
              tone="danger"
              size="sm"
              icon="stop"
              disabled={picked === null || !picked.owned || busy !== null}
              onPress={() => (picked ? void act('stop', picked) : undefined)}
            >
              Stop
            </Button>
          </Row>
          <OpenInSelect labelHidden />
        </Row>
        {picked?.owned ? (
          <>
            <Row gap="sm" align="center" justify="between" wrap>
              <Button
                key="pair"
                variant="outline"
                size="sm"
                icon="agent"
                disabled={busy !== null || picked.state !== 'running'}
                onPress={() => void act('pair', picked)}
              >
                Pair with agent
              </Button>
              <Select
                label="Agent"
                labelHidden
                value={read(pairAgent)}
                options={AGENTS}
                onChange={(value) => set(pairAgent, value as PairAgent)}
              />
            </Row>
            <Text muted size="xs">
              The agent can read this server's token file and run code in the notebook.
            </Text>
          </>
        ) : null}
      </Box>
      {busy !== null ? <Spinner label={busy === 'open' ? 'Opening the notebook' : busy === 'pair' ? 'Starting the agent' : 'Stopping marimo'} /> : null}
      {note !== undefined ? <Callout tone="success">{note}</Callout> : null}
      {error !== null ? <Callout tone="danger">{error}</Callout> : null}
      {rows.length === 0 && !state.loading && state.error === null ? (
        <EmptyState
          icon="activity"
          title="No marimo servers running"
          description="Open a notebook from the Notebooks tab to start a server."
        />
      ) : (
        <Table
          label="Running marimo servers"
          columns={COLUMNS}
          rows={rows.map(runtimeRowOf)}
          loading={state.loading}
          emptyText="No marimo servers running"
          selectionMode="single"
          selected={picked ? [String(picked.port)] : []}
          onSelectionChange={({ keys }) => set(selected, keys.length > 0 ? Number(keys[0]) : null)}
          onRowAction={({ key }) => {
            const row = rows.find((r) => r.port === Number(key))
            if (row?.owned) void act('open', row)
          }}
        />
      )}
    </Stack>
  )
}
