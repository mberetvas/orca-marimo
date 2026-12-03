import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { NB } from '../core/test-fixtures'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'

const ws = (over: Record<string, unknown>) => ({
  id: 'w1',
  kind: 'worktree',
  name: 'w',
  project: 'proj',
  path: '/w',
  branch: 'main',
  hostId: 'local',
  projectId: 'p1',
  ...over
})

async function mount(
  files: Record<string, string>,
  workspaces: unknown[],
  settings: Record<string, string> = {},
  results: Record<string, unknown> = {}
) {
  const host = mockHost({ results: { 'workspace.list': { workspaces, truncated: false }, ...results } as never, settings })
  const worker = await mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWith(orca, fakeDeps({ orca, files })) } as any,
    { host }
  )
  return worker
}

test('notebooks.list maps workspaces', async () => {
  const worker = await mount(
    {
      '/w/a.py': NB,
      '/w/plain.py': 'print(1)',
      '/remote/r.py': NB
    },
    [ws({}), ws({ id: 'w2', path: '/remote', hostId: 'ssh:x' })]
  )
  assert.deepEqual(await worker.request('notebooks.list', { source: 'project' }), {
    notebooks: [
      {
        path: '/w/a.py',
        workspaceId: 'w1',
        workspaceName: 'w',
        projectName: 'proj',
        source: 'project',
        generatedWith: '0.25.2',
        hasInlineDeps: false
      }
    ],
    truncated: false
  })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('notebooks.list scans workspaces with a null hostId and skips a missing folder', async () => {
  const worker = await mount({ '/w/a.py': NB }, [
    ws({ hostId: null }),
    ws({ id: 'w3', path: '/gone' })
  ])
  const out = (await worker.request('notebooks.list', { source: 'project' })) as {
    notebooks: { path: string }[]
  }
  assert.deepEqual(out.notebooks.map((n) => n.path), ['/w/a.py'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('notebooks.list reports truncated when a root hits the limit', async () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 501; i++) files[`/w/n${String(i).padStart(3, '0')}.py`] = NB
  const worker = await mount(files, [ws({})])
  const out = (await worker.request('notebooks.list', { source: 'project' })) as {
    notebooks: unknown[]
    truncated: boolean
  }
  assert.equal(out.notebooks.length, 500)
  assert.equal(out.truncated, true)
  await worker.deactivate()
})

test('notebooks.list library scans the libraryPath setting', async () => {
  const worker = await mount(
    { '/home/u/Orca Marimo/notebooks/l.py': NB, '/w/a.py': NB },
    [ws({})],
    {}
  )
  const lib = (await worker.request('notebooks.list', { source: 'library' })) as {
    notebooks: {
      path: string
      workspaceId: string | null
      workspaceName: string | null
      projectName: string | null
      source: string
    }[]
  }
  assert.deepEqual(lib.notebooks.map((n) => [n.path, n.workspaceId, n.workspaceName, n.projectName, n.source]), [
    ['/home/u/Orca Marimo/notebooks/l.py', null, null, null, 'library']
  ])
  const all = (await worker.request('notebooks.list', { source: 'all' })) as typeof lib
  assert.deepEqual(all.notebooks.map((n) => n.path), ['/w/a.py', '/home/u/Orca Marimo/notebooks/l.py'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('notebooks.list library expands ~ in a custom libraryPath', async () => {
  const worker = await mount({ '/home/u/mine/l.py': NB }, [], { libraryPath: '~/mine' })
  const lib = (await worker.request('notebooks.list', { source: 'library' })) as {
    notebooks: { path: string }[]
  }
  assert.deepEqual(lib.notebooks.map((n) => n.path), ['/home/u/mine/l.py'])
  await worker.deactivate()
})

test('notebooks.list all: a library inside a scanned workspace is listed once, as a library row', async () => {
  const worker = await mount(
    { '/w/a.py': NB, '/w/lib/l.py': NB },
    [ws({})],
    { libraryPath: '/w/lib' }
  )
  const all = (await worker.request('notebooks.list', { source: 'all' })) as {
    notebooks: { path: string; source: string; workspaceId: string | null }[]
  }
  assert.deepEqual(all.notebooks.map((n) => [n.path, n.source, n.workspaceId]), [
    ['/w/a.py', 'project', 'w1'],
    ['/w/lib/l.py', 'library', null]
  ])
  // Projects alone still shows it under its workspace.
  const project = (await worker.request('notebooks.list', { source: 'project' })) as typeof all
  assert.deepEqual(project.notebooks.map((n) => [n.path, n.source]), [
    ['/w/a.py', 'project'],
    ['/w/lib/l.py', 'project']
  ])
  await worker.deactivate()
})

const FOCUSED = { workspaceId: 'w2', branch: 'main', displayName: 'two', terminals: [] }

test('notebooks.list this: only the focused workspace, no library', async () => {
  const worker = await mount(
    { '/w/a.py': NB, '/w2/b.py': NB, '/home/u/Orca Marimo/notebooks/l.py': NB },
    [ws({}), ws({ id: 'w2', name: 'two', path: '/w2' })],
    {},
    { 'workspace.readContext': FOCUSED }
  )
  const out = (await worker.request('notebooks.list', { source: 'this' })) as {
    notebooks: { path: string; workspaceId: string; source: string }[]
    truncated: boolean
    reason?: string
  }
  assert.deepEqual(out.notebooks.map((n) => [n.path, n.workspaceId, n.source]), [['/w2/b.py', 'w2', 'project']])
  assert.equal(out.reason, undefined)
  // The other sources are unchanged: project still scans every workspace.
  const all = (await worker.request('notebooks.list', { source: 'project' })) as typeof out
  assert.deepEqual(all.notebooks.map((n) => n.path), ['/w/a.py', '/w2/b.py'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('notebooks.list this: no focused workspace gives no rows and a reason, and scans nothing', async () => {
  const worker = await mount({ '/w/a.py': NB }, [ws({})], {}, { 'workspace.readContext': null })
  assert.deepEqual(await worker.request('notebooks.list', { source: 'this' }), {
    notebooks: [],
    truncated: false,
    reason: 'no_focused_project'
  })
  await worker.deactivate()
})

test('notebooks.list this: a focused workspace that is remote or not listed gives no rows', async () => {
  const remote = await mount({ '/w/a.py': NB }, [ws({ id: 'w2', hostId: 'ssh:x' })], {}, { 'workspace.readContext': FOCUSED })
  assert.deepEqual(
    ((await remote.request('notebooks.list', { source: 'this' })) as { notebooks: unknown[] }).notebooks,
    []
  )
  await remote.deactivate()
  const unlisted = await mount({ '/w/a.py': NB }, [ws({})], {}, { 'workspace.readContext': FOCUSED })
  assert.deepEqual(
    ((await unlisted.request('notebooks.list', { source: 'this' })) as { notebooks: unknown[] }).notebooks,
    []
  )
  await unlisted.deactivate()
})
