// The notebook library controls of the Notebooks tab: create a notebook, copy between the library and
// a project, and the two one-off setups (add the folder to Orca, version it with git).
import { atom, Box, Button, Callout, Input, plugin, read, Row, Select, set, Spinner, Stack, Text } from 'orca'
import { notebookNameError } from '../core/library'
import type { NotebookInfo } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { activeTab, selectedNotebook } from './nav'
import { loadPackages } from './packages'
import { isPlanPreparing, requestPlan } from './plan'
import { errorMessage } from './query'
import { loadRunning } from './running'

interface Workspace {
  id: string
  name: string
  project: string | null
  path: string
}
interface State {
  status: { path: string; registered: boolean; git: boolean } | null
  workspaces: Workspace[]
}
interface Form {
  name: string
  /** The workspace a library notebook is copied to; empty means the first one. */
  target: string
  /** The name being created while marimo starts. */
  creating: string | null
  error: string | null
}

const state = atom<State>('library.state', { status: null, workspaces: [] }, { persist: 'memory' })
const form = atom<Form>('library.form', { name: '', target: '', creating: null, error: null }, { persist: 'memory' })
const patch = (p: Partial<Form>) => set(form, { ...read(form), ...p })

/** The library's setup state and the workspaces to copy to. A failure leaves the buttons out, not the list. */
export async function loadLibrary(): Promise<void> {
  const [status, list] = await Promise.all([
    plugin.request('library.status', {}).catch(() => null),
    plugin.request('workspaces.list', {}).catch(() => null)
  ])
  set(state, { status, workspaces: list?.workspaces ?? read(state).workspaces })
}

/** Runs one action: its failure shows under the controls. */
async function act(run: () => Promise<void>): Promise<void> {
  patch({ error: null })
  try {
    await run()
  } catch (e) {
    patch({ error: errorMessage(e) })
  }
}

const planCopy = (src: string, destDir: () => Promise<string>) =>
  act(() => requestPlan(async () => plugin.request('library.planCopy', { src, destDir: await destDir() })))

const copyToLibrary = (n: NotebookInfo) => planCopy(n.path, async () => (await plugin.request('library.status', {})).path)

const copyToProject = (n: NotebookInfo, workspace: Workspace) => planCopy(n.path, async () => workspace.path)

async function createNotebook(onChanged: () => void): Promise<void> {
  const name = read(form).name
  patch({ creating: name, error: null })
  try {
    const r = await plugin.request('library.new', { name }, { timeoutMs: LONG_REQUEST_MS })
    set(form, { ...read(form), name: '', creating: null })
    set(selectedNotebook, r.path)
    if (read(activeTab) === 'packages') void loadPackages() // switched over while marimo started: scan the new file
    onChanged()
    void loadRunning() // the Running tab lists the server just started
  } catch (e) {
    patch({ creating: null, error: errorMessage(e) })
    // The file is written before marimo starts, so it can exist although the request failed.
    onChanged()
    void loadRunning()
  }
}

const workspaceLabel = (w: Workspace) => (w.project ? `${w.project} / ${w.name}` : w.name)

/** Inline "Copy to library" button for the Notebooks action bar when a project notebook is selected. */
export function CopyToLibraryButton(props: { picked: NotebookInfo | null }) {
  const { picked } = props
  if (picked?.source !== 'project') return null
  return (
    <Button variant="outline" size="sm" icon="copy" disabled={isPlanPreparing()} onPress={() => void copyToLibrary(picked)}>
      Copy to library
    </Button>
  )
}

/** `picked` is the selected row; `onChanged` loads the notebook list again. */
export function LibraryTools(props: { picked: NotebookInfo | null; inLibraryView: boolean; onChanged: () => void }) {
  const { picked, inLibraryView, onChanged } = props
  const { status, workspaces } = read(state)
  const f = read(form)
  const nameError = f.name === '' ? null : notebookNameError(f.name)
  const busy = f.creating !== null
  const target = workspaces.find((w) => w.id === f.target) ?? workspaces[0] ?? null
  const showSetup = inLibraryView && status !== null && (!status.registered || !status.git)
  const showCopyToProject = picked?.source === 'library'
  const showCard = inLibraryView || showCopyToProject
  if (!showCard && f.error === null) return null
  return (
    <Stack gap="sm">
      {showCard ? (
        <Box border background="card" padding="sm" radius="md" gap="sm">
          {inLibraryView ? (
            <Stack gap="xs">
              <Row gap="sm" align="end">
                <Box grow>
                  <Input
                    label="New notebook"
                    placeholder="name"
                    value={f.name}
                    invalid={nameError !== null}
                    disabled={busy}
                    onChange={(name) => patch({ name })}
                  />
                </Box>
                <Button
                  variant="solid"
                  tone="accent"
                  size="sm"
                  icon="add"
                  disabled={busy || f.name === '' || nameError !== null}
                  onPress={() => void createNotebook(onChanged)}
                >
                  New
                </Button>
              </Row>
              {nameError !== null ? (
                <Text muted size="xs">
                  {nameError}
                </Text>
              ) : null}
              {busy ? <Spinner label={`Starting marimo for ${f.creating}.py`} /> : null}
            </Stack>
          ) : null}
          {showCopyToProject ? (
            <Row gap="sm" align="end">
              <Box grow>
                <Select
                  label="Target workspace"
                  value={target?.id}
                  options={workspaces.map((w) => ({ value: w.id, label: workspaceLabel(w) }))}
                  disabled={workspaces.length === 0}
                  onChange={(id) => patch({ target: id })}
                />
              </Box>
              <Button
                variant="outline"
                size="sm"
                icon="copy"
                disabled={target === null || isPlanPreparing()}
                onPress={() => (target ? void copyToProject(picked, target) : undefined)}
              >
                Copy to project
              </Button>
            </Row>
          ) : null}
          {showSetup ? (
            <Row gap="xs" wrap>
              {!status.registered ? (
                <Button
                  variant="outline"
                  size="sm"
                  icon="folder"
                  disabled={isPlanPreparing()}
                  onPress={() => void act(() => requestPlan(() => plugin.request('library.planRegister', {})))}
                >
                  Add library to Orca
                </Button>
              ) : null}
              {!status.git ? (
                <Button
                  variant="outline"
                  size="sm"
                  icon="branch"
                  disabled={isPlanPreparing()}
                  onPress={() => void act(() => requestPlan(() => plugin.request('library.planGitInit', {})))}
                >
                  Version with git
                </Button>
              ) : null}
            </Row>
          ) : null}
        </Box>
      ) : null}
      {f.error !== null ? <Callout tone="danger">{f.error}</Callout> : null}
    </Stack>
  )
}
