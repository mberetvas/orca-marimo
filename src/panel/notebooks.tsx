import {
  atom,
  Box,
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Link,
  on,
  plugin,
  read,
  Row,
  Select,
  set,
  Skeleton,
  Spinner,
  Stack,
  Table,
  Text,
  type Disposable,
  type TableRow
} from 'orca'
import type { NotebookInfo, NotebookSource } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { VenvOffer } from './environment'
import { CopyToLibraryButton, LibraryTools, loadLibrary } from './library'
import { activeTab, selectedNotebook as selected } from './nav'
import { OpenInSelect } from './open-in'
import { loadPackages } from './packages'
import { baseName, shortPath } from './paths'
import { createQuery, errorMessage } from './query'
import { loadRunning } from './running'

type Source = NotebookSource
interface NotebooksData {
  notebooks: NotebookInfo[]
  truncated: boolean
  /** Why the list is empty when that is not "no notebooks" (nothing is focused). */
  reason: 'no_focused_project' | null
}
const EMPTY_NOTEBOOKS: NotebooksData = { notebooks: [], truncated: false, reason: null }

const SOURCES = [
  { value: 'this', label: 'This project' },
  { value: 'project', label: 'All projects' },
  { value: 'library', label: 'Library' },
  { value: 'all', label: 'All' }
]
// The workspace is the section title, so a row needs only the notebook and its marimo version.
const COLUMNS = [
  { key: 'name', label: 'Notebook' },
  { key: 'version', label: 'Version', width: 'sm' as const, align: 'end' as const }
]

const source = atom<Source>('notebooks.source', 'this', { persist: 'memory' })
const notebooksQuery = createQuery<NotebooksData>('notebooks.loaded', EMPTY_NOTEBOOKS, { initialLoading: true })
/** The last Open: `path` is set while marimo starts. */
interface Opening {
  path: string | null
  error: string | null
  /** The error's plugin code, for the follow-up link (e.g. `env_missing`). */
  errorCode?: string | null
  warning: 'marimo-only' | null
  /** The server shown still runs in another env than the notebook's now. */
  envWarning?: string
  /** The notebook refused with `inline_deps_review`: "Open anyway" resends its open. */
  review?: NotebookInfo
}
const opening = atom<Opening>('notebooks.opening', { path: null, error: null, warning: null }, { persist: 'memory' })

/** Only the library and all views show the library's tools. */
const showsLibrary = (s: Source) => s === 'library' || s === 'all'

/** The empty table's text: nothing focused, an empty project, or nothing anywhere. */
function emptyTextOf(reason: NotebooksData['reason'], s: Source): string {
  if (reason === 'no_focused_project') return 'No focused project'
  return s === 'this' ? 'No marimo notebooks in this project' : 'No marimo notebooks found'
}

export function rowOf(n: NotebookInfo, showFolder = false): TableRow {
  return {
    key: n.path,
    cells: {
      name: showFolder ? shortPath(n.path) : baseName(n.path),
      version: n.generatedWith ?? ''
    }
  }
}

export interface Section {
  key: string
  title: string
  project: string | null
  notebooks: NotebookInfo[]
}

/** One section per workspace in the order they first appear, the library last. */
export function sectionsOf(notebooks: NotebookInfo[]): Section[] {
  const byKey = new Map<string, Section>()
  for (const n of notebooks) {
    const key = n.workspaceId ?? 'library'
    let section = byKey.get(key)
    if (!section) {
      section = {
        key,
        title: n.workspaceId === null ? 'Library' : (n.workspaceName ?? n.workspaceId),
        project: n.workspaceId === null ? null : n.projectName,
        notebooks: []
      }
      byKey.set(key, section)
    }
    section.notebooks.push(n)
  }
  const all = [...byKey.values()]
  return [...all.filter((x) => x.key !== 'library'), ...all.filter((x) => x.key === 'library')]
}

/** The accessible name of a section's table: the project tells two same-named workspaces apart. */
const tableLabel = (section: Section) =>
  `Notebooks: ${section.project ? `${section.project} / ${section.title}` : section.title}`

export async function loadNotebooks(): Promise<void> {
  const currentSource = read(source)
  await notebooksQuery.run(async () => {
    if (showsLibrary(currentSource)) void loadLibrary()
    const r = await plugin.request('notebooks.list', { source: currentSource })
    return { notebooks: r.notebooks, truncated: r.truncated, reason: r.reason ?? null }
  })
}

/** Loads the list now and again whenever the focused workspace changes. */
export function watchNotebooks(): Disposable {
  void loadNotebooks()
  return on('workspace.changed', () => void loadNotebooks())
}

/** Drops an "Open anyway" prompt once another notebook (or none) is selected. */
function dropReviewOfOther(path: string | null): void {
  const { review } = read(opening)
  if (review && review.path !== path) set(opening, { path: null, error: null, warning: null })
}

/**
 * Starts marimo for a notebook and opens it in an Orca browser tab. `trustInlineDeps` is for this one request
 * only: it is set by "Open anyway" and never remembered.
 */
export async function openNotebook(n: NotebookInfo, trustInlineDeps = false): Promise<void> {
  if (read(opening).path !== null) return
  set(selected, n.path) // "Install missing" scans the notebook that was just opened
  set(opening, { path: n.path, error: null, warning: null })
  try {
    const r = await plugin.request(
      'notebook.open',
      { path: n.path, workspaceId: n.workspaceId, ...(trustInlineDeps ? { trustInlineDeps: true } : {}) },
      { timeoutMs: LONG_REQUEST_MS }
    )
    set(opening, { path: null, error: null, warning: r.warning, envWarning: r.envWarning })
    void loadRunning() // the Running tab lists the server just started
  } catch (e) {
    const errorCode = (e as { code?: string } | null)?.code ?? null
    set(opening, {
      path: null,
      error: errorMessage(e),
      errorCode,
      warning: null,
      review: errorCode === 'inline_deps_review' ? n : undefined
    })
  }
}

function OpenStatus() {
  const state = read(opening)
  if (state.path !== null) return <Spinner label={`Starting marimo for ${baseName(state.path)}`} />
  const { review } = state
  return (
    <>
      {state.error !== null && review ? (
        <Callout tone="warning">
          <Stack gap="xs">
            {state.error.split('\n').map((line, i) => (
              <Text key={i}>{line}</Text>
            ))}
            {read(selected) === review.path ? (
              <Button variant="outline" size="sm" onPress={() => void openNotebook(review, true)}>
                Open anyway
              </Button>
            ) : null}
          </Stack>
        </Callout>
      ) : state.error !== null ? (
        <Callout tone="danger">
          <Stack gap="xs">
            <Text>{state.error}</Text>
            {state.errorCode === 'env_missing' ? (
              <Link onPress={() => set(activeTab, 'environment')}>Go to Envs</Link>
            ) : null}
          </Stack>
        </Callout>
      ) : null}
      {state.envWarning ? <Callout tone="warning">{state.envWarning}</Callout> : null}
      {state.warning === 'marimo-only' ? (
        <Callout tone="warning">
          <Stack gap="xs">
            <Text>Opened with the default env: only marimo is installed, so the notebook's imports may fail.</Text>
            <Link
              onPress={() => {
                set(activeTab, 'packages')
                void loadPackages()
              }}
            >
              Install missing
            </Link>
          </Stack>
        </Callout>
      ) : null}
    </>
  )
}

function SectionTable(props: { section: Section; loading: boolean }) {
  const { section, loading } = props
  const pick = read(selected)
  const names = section.notebooks.map((n) => baseName(n.path))
  const rows = section.notebooks.map((n) => rowOf(n, names.filter((x) => x === baseName(n.path)).length > 1))
  const own = pick !== null && section.notebooks.some((n) => n.path === pick)
  const find = (key: string) => section.notebooks.find((n) => n.path === key)
  return (
    <Stack gap="xs">
      <Row gap="sm" align="center" justify="between">
        <Heading level={3}>{section.title}</Heading>
        {section.project !== null ? (
          <Text muted size="xs" truncate>
            {section.project}
          </Text>
        ) : null}
      </Row>
      <Table
        label={tableLabel(section)}
        columns={COLUMNS}
        rows={rows}
        loading={loading}
        selectionMode="single"
        selected={own ? [pick] : []}
        onSelectionChange={({ keys }) => {
          if (keys.length === 0 && !own) return
          const next = keys.length > 0 ? String(keys[0]) : null
          set(selected, next)
          dropReviewOfOther(next)
        }}
        onRowAction={({ key }) => {
          const n = find(key)
          if (n) void openNotebook(n)
        }}
      />
    </Stack>
  )
}

export function NotebooksTab() {
  const state = notebooksQuery.read()
  const { notebooks, truncated, reason } = state.data
  const sections = sectionsOf(notebooks)
  const pick = read(selected)
  const picked = notebooks.find((n) => n.path === pick) ?? null
  const busy = read(opening).path !== null
  return (
    <Stack gap="sm">
      <Row gap="sm" align="center">
        <Box grow>
          <Select
            label="Source"
            labelHidden
            value={read(source)}
            options={SOURCES}
            onChange={(value) => {
              set(source, value as Source)
              void loadNotebooks()
            }}
          />
        </Box>
        <IconButton
          icon="refresh"
          label="Refresh"
          tooltip="Refresh"
          variant="ghost"
          size="sm"
          disabled={state.loading}
          onPress={() => void loadNotebooks()}
        />
      </Row>
      {state.error !== null ? <Callout tone="danger">{state.error}</Callout> : null}
      <Box border background="card" padding="sm" radius="md" gap="xs">
        <Text muted={picked === null} weight={picked !== null ? 'medium' : 'regular'} size="xs" truncate>
          {picked ? baseName(picked.path) : 'Select a notebook, or double-click a row'}
        </Text>
        <Row gap="sm" align="center" justify="between" wrap>
          <Row gap="xs" align="center" wrap>
            <Button
              variant="solid"
              tone="accent"
              size="sm"
              icon="play"
              disabled={picked === null || busy}
              onPress={() => (picked ? void openNotebook(picked) : undefined)}
            >
              Open
            </Button>
            <CopyToLibraryButton picked={picked} />
          </Row>
          <OpenInSelect labelHidden />
        </Row>
      </Box>
      <OpenStatus />
      <VenvOffer whenUnset />
      <LibraryTools picked={picked} inLibraryView={showsLibrary(read(source))} onChanged={() => void loadNotebooks()} />
      {state.loading && notebooks.length === 0 && state.error === null ? (
        <Skeleton shape="text" lines={3} label="Loading notebooks" />
      ) : notebooks.length === 0 ? (
        <EmptyState
          icon="book"
          title={emptyTextOf(reason, read(source))}
          description={
            reason === 'no_focused_project'
              ? 'Focus a workspace or switch the source filter above.'
              : 'Create one in the Library view or open a project containing marimo notebooks.'
          }
        />
      ) : (
        sections.map((section) => <SectionTable key={section.key} section={section} loading={state.loading} />)
      )}
      {truncated ? (
        <Text muted size="xs">
          Showing the first 500 notebooks per folder
        </Text>
      ) : null}
    </Stack>
  )
}
