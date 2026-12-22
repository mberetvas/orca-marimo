import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { activateWith } from '../worker'
import { fakeDeps } from './fake-deps'
import {
  currentWorkspace,
  findWorkspace,
  focusedWorkspaceId,
  focusedWorkspacePath,
  isLibraryRegistered,
  isLocalWorkspace,
  libraryRoot,
  listLocalWorkspaces,
  requireAbsoluteLibrary,
  targetWorkspace,
  workspaceForNotebook
} from './workspaces'

const ws = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  kind: 'worktree' as const,
  name: 'w',
  project: 'proj',
  projectId: 'p1',
  path: '/w',
  branch: 'main',
  hostId: 'local' as string | null,
  ...over
})

const FOCUSED = (workspaceId: string) => ({ workspaceId, branch: 'main', displayName: 'w', terminals: [] })

const code = (expected: string) => (e: unknown) =>
  (e as { code?: string }).code === expected || String(e).includes(expected)

async function setup(
  opts: {
    workspaces?: unknown[]
    context?: unknown
    results?: Record<string, unknown>
    settings?: Record<string, unknown>
  } = {}
) {
  const results: Record<string, unknown> = {
    ...(opts.workspaces !== undefined ? { 'workspace.list': { workspaces: opts.workspaces, truncated: false } } : {}),
    ...(opts.context !== undefined ? { 'workspace.readContext': opts.context } : {}),
    ...opts.results
  }
  const host = mockHost({ results: results as never, settings: opts.settings as never })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWith(orca, (deps = fakeDeps({ orca }))) } as any,
    { host }
  )
  return { host, worker, deps }
}

test('isLocalWorkspace and listLocalWorkspaces keep null/local hostIds and exclude remote ones', async () => {
  assert.equal(isLocalWorkspace({ hostId: null }), true)
  assert.equal(isLocalWorkspace({ hostId: 'local' }), true)
  assert.equal(isLocalWorkspace({ hostId: 'ssh:box' }), false)
  assert.equal(isLocalWorkspace({ hostId: 'runtime:1' }), false)

  const { worker, deps } = await setup({
    workspaces: [
      ws({ id: 'w1', hostId: 'local' }),
      ws({ id: 'w2', hostId: null, path: '/w2' }),
      ws({ id: 'w3', hostId: 'ssh:box', path: '/remote' }),
      ws({ id: 'w4', hostId: 'runtime:1', path: '/rt' })
    ]
  })
  assert.deepEqual(
    (await listLocalWorkspaces(deps)).map((w) => w.id),
    ['w1', 'w2']
  )
  await worker.deactivate()
})

test('focusedWorkspaceId and targetWorkspace return the focused id or reject no_workspace', async () => {
  const ok = await setup({ context: FOCUSED('w9'), workspaces: [ws({ id: 'w9' })] })
  assert.equal(await focusedWorkspaceId(ok.deps), 'w9')
  assert.equal(await targetWorkspace(ok.deps), 'w9')
  await ok.worker.deactivate()

  for (const ctx of [null, { branch: 'main', displayName: 'x', terminals: [] }]) {
    const s = await setup({ context: ctx })
    assert.equal(await focusedWorkspaceId(s.deps), null)
    await assert.rejects(targetWorkspace(s.deps), code('no_workspace'))
    await s.worker.deactivate()
  }
})

test('targetWorkspace rejects a focused workspace that is not local', async () => {
  for (const workspaces of [[ws({ id: 'w1', hostId: 'ssh:box' })], [ws({ id: 'w1', hostId: 'runtime:1' })], []]) {
    const s = await setup({ context: FOCUSED('w1'), workspaces })
    await assert.rejects(
      targetWorkspace(s.deps),
      (e: unknown) => code('no_workspace')(e) && (e as Error).message.includes('local workspace')
    )
    await s.worker.deactivate()
  }
})

test('workspaceForNotebook never falls back to a remote focused workspace', async () => {
  const s = await setup({
    context: FOCUSED('remote'),
    workspaces: [ws({ id: 'remote', path: '/remote', hostId: 'ssh:x' })]
  })
  assert.deepEqual(await workspaceForNotebook(s.deps, '/elsewhere/nb.py', null), { id: null, ws: null })
  assert.deepEqual(await workspaceForNotebook(s.deps, '/elsewhere/nb.py', 'remote'), { id: null, ws: null })
  await s.worker.deactivate()
})

test('currentWorkspace joins focused workspace with its projectId', async () => {
  const workspaces = [ws({ id: 'w1', projectId: 'p1' }), ws({ id: 'w2', projectId: null })]

  const focused = await setup({ workspaces, context: FOCUSED('w1') })
  assert.deepEqual(await currentWorkspace(focused.deps), { workspaceId: 'w1', projectId: 'p1' })
  await focused.worker.deactivate()

  const missing = await setup({ workspaces, context: FOCUSED('w-missing') })
  assert.deepEqual(await currentWorkspace(missing.deps), { workspaceId: 'w-missing', projectId: null })
  await missing.worker.deactivate()

  const none = await setup({ workspaces, context: null })
  assert.deepEqual(await currentWorkspace(none.deps), { workspaceId: null, projectId: null })
  await none.worker.deactivate()
})

test('focusedWorkspacePath returns local focused path and null for unfocused, remote, or host error', async () => {
  const local = await setup({ workspaces: [ws({ id: 'w1', path: '/work/proj' })], context: FOCUSED('w1') })
  assert.equal(await focusedWorkspacePath(local.deps), '/work/proj')
  await local.worker.deactivate()

  const remote = await setup({
    workspaces: [ws({ id: 'w1', path: '/work/proj', hostId: 'ssh:x' })],
    context: FOCUSED('w1')
  })
  assert.equal(await focusedWorkspacePath(remote.deps), null)
  await remote.worker.deactivate()

  const unfocused = await setup({ workspaces: [ws({ id: 'w1', path: '/work/proj' })], context: null })
  assert.equal(await focusedWorkspacePath(unfocused.deps), null)
  await unfocused.worker.deactivate()

  const failing = await setup({
    results: {
      'workspace.readContext': () => {
        throw hostError('host_unavailable', 'host down')
      }
    }
  })
  assert.equal(await focusedWorkspacePath(failing.deps), null)
  await failing.worker.deactivate()
})

test('findWorkspace matches local workspaces by id and excludes remote or missing ones', async () => {
  const { worker, deps } = await setup({
    workspaces: [ws({ id: 'w1', hostId: 'local' }), ws({ id: 'w2', hostId: null }), ws({ id: 'w3', hostId: 'ssh:x' })]
  })
  assert.equal((await findWorkspace(deps, 'w1'))?.id, 'w1')
  assert.equal((await findWorkspace(deps, 'w2'))?.id, 'w2')
  assert.equal(await findWorkspace(deps, 'w3'), null)
  assert.equal(await findWorkspace(deps, 'nope'), null)
  await worker.deactivate()
})

test('workspaceForNotebook prefers named local, then deepest containing local, then focused', async () => {
  const workspaces = [
    ws({ id: 'outer', path: '/work' }),
    ws({ id: 'inner', path: '/work/sub' }),
    ws({ id: 'remote', path: '/work/sub/deep', hostId: 'ssh:x' }),
    ws({ id: 'other', path: '/other' })
  ]
  const { worker, deps } = await setup({ workspaces, context: FOCUSED('other') })

  // Named local workspace wins even if notebook is inside another workspace.
  const named = await workspaceForNotebook(deps, '/work/sub/nb.py', 'other')
  assert.equal(named.id, 'other')
  assert.equal(named.ws?.id, 'other')

  // Deepest local containing workspace wins for nested workspaces; remote deeper workspace is ignored.
  const nested = await workspaceForNotebook(deps, '/work/sub/deep/nb.py', null)
  assert.equal(nested.id, 'inner')
  assert.equal(nested.ws?.id, 'inner')

  // Named remote workspace is ignored, falling back to deepest containing local workspace.
  const namedRemote = await workspaceForNotebook(deps, '/work/nb.py', 'remote')
  assert.equal(namedRemote.id, 'outer')
  assert.equal(namedRemote.ws?.id, 'outer')

  // Notebook outside all workspaces falls back to focused workspace.
  const fallback = await workspaceForNotebook(deps, '/elsewhere/nb.py', null)
  assert.equal(fallback.id, 'other')
  assert.equal(fallback.ws?.id, 'other')
  await worker.deactivate()

  // Outside all workspaces with nothing focused returns null.
  const unfocused = await setup({ workspaces, context: null })
  assert.deepEqual(await workspaceForNotebook(unfocused.deps, '/elsewhere/nb.py', null), { id: null, ws: null })
  await unfocused.worker.deactivate()

  // Host error during focused fallback propagates rather than turning into null.
  const failing = await setup({
    workspaces: [],
    results: {
      'workspace.readContext': () => {
        throw hostError('host_unavailable', 'host down')
      }
    }
  })
  await assert.rejects(workspaceForNotebook(failing.deps, '/elsewhere/nb.py', null), /host down/)
  await failing.worker.deactivate()
})

test('libraryRoot expands ~, trims whitespace, strips trailing slashes, and falls back to default', async () => {
  const def = await setup({ settings: {} })
  assert.equal(await libraryRoot(def.deps), '/home/u/Orca Marimo/notebooks')
  await def.worker.deactivate()

  const blank = await setup({ settings: { libraryPath: '   ' } })
  assert.equal(await libraryRoot(blank.deps), '/home/u/Orca Marimo/notebooks')
  await blank.worker.deactivate()

  const tilde = await setup({ settings: { libraryPath: ' ~/mine/// ' } })
  assert.equal(await libraryRoot(tilde.deps), '/home/u/mine')
  await tilde.worker.deactivate()

  const rootSlash = await setup({ settings: { libraryPath: '///' } })
  assert.equal(await libraryRoot(rootSlash.deps), '/')
  await rootSlash.worker.deactivate()
})

test('requireAbsoluteLibrary rejects relative libraryPath with invalid_path', async () => {
  const ok = await setup({ settings: { libraryPath: '~/mine/' } })
  assert.equal(await requireAbsoluteLibrary(ok.deps), '/home/u/mine')
  await ok.worker.deactivate()

  const rel = await setup({ settings: { libraryPath: 'relative/lib/' } })
  await assert.rejects(requireAbsoluteLibrary(rel.deps), code('invalid_path'))
  await rel.worker.deactivate()
})

test('isLibraryRegistered matches exact local workspace (ignoring trailing slashes) and excludes nested or remote', async () => {
  const lib = '/home/u/Orca Marimo/notebooks'

  const exact = await setup({ workspaces: [ws({ path: `${lib}/`, hostId: 'local' })] })
  assert.equal(await isLibraryRegistered(exact.deps, lib), true)
  assert.equal(await isLibraryRegistered(exact.deps, `${lib}///`), true)
  await exact.worker.deactivate()

  const nestedOrRemote = await setup({
    workspaces: [ws({ path: `${lib}/sub`, hostId: 'local' }), ws({ id: 'r', path: lib, hostId: 'ssh:x' })]
  })
  assert.equal(await isLibraryRegistered(nestedOrRemote.deps, lib), false)
  await nestedOrRemote.worker.deactivate()
})
