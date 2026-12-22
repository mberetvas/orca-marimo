import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildLaunchCommand } from '../core/launch'
import { joinCommand } from '../core/shell'
import { isMarimoNotebook } from '../core/notebook'
import { NB } from '../core/test-fixtures'
import type { CommandPlan } from '../protocol'
import { activateWith } from '../worker'
import type { Deps } from '../worker/deps'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const fixture = await nodeFs.readText(
  fileURLToPath(new URL('../../test/fixtures/marimo-headless-start.txt', import.meta.url))
)
const MARIMO_LINES = fixture.replaceAll('2799', '2718').replaceAll('spiketoken123', 'tok').split('\n')
const URL_2718 = 'http://127.0.0.1:2718/?access_token=tok'
const PLAIN_2718 = 'http://127.0.0.1:2718/'
const DEFAULT_MARIMO = '/home/u/.orca-marimo/envs/default/bin/marimo'
const TOKEN_FILE = '/home/u/.orca-marimo/run/2718.token'
const LIB = '/home/u/Orca Marimo/notebooks'
const ok: RunResult = { code: 0, stdout: '{"ok":true}', stderr: '' }
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c

const ws = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  kind: 'worktree',
  name: 'w',
  project: 'proj',
  projectId: 'p1',
  path: '/w',
  branch: 'main',
  hostId: 'local',
  ...over
})
const tabCommand = joinCommand(['/orca/bin/orca', 'tab', 'create', '--url', URL_2718, '--worktree', 'path:/w', '--json'])

async function mount(
  opts: {
    workspaces?: unknown[]
    files?: Record<string, string>
    settings?: Record<string, string>
    readContext?: unknown
    overrides?: Partial<Deps>
    marimo?: boolean
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: opts.workspaces ?? [ws()], truncated: false },
      'workspace.readContext':
        opts.readContext === undefined
          ? { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] }
          : opts.readContext,
      'terminal.create': { terminalId: 't1' },
      'terminal.read': { lines: MARIMO_LINES, truncated: false }
    },
    settings: opts.settings ?? {}
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({
          orca,
          files: {
            '/w/a.py': NB,
            ...(opts.marimo === false ? {} : { [DEFAULT_MARIMO]: '' }),
            ...opts.files
          },
          commands: { [tabCommand]: ok },
          overrides: opts.overrides
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const stored = (host: ReturnType<typeof mockHost>, plan: CommandPlan) => host.data().storage[`plans:${plan.id}`]

// ---- library.new ----

test('library.new creates the library folder and opens a sandbox marimo on <library>/<name>.py', async () => {
  const { host, worker, deps } = await mount()
  const out = await worker.request('library.new', { name: 'scratch' })
  assert.deepEqual(out, { path: `${LIB}/scratch.py`, url: PLAIN_2718, port: 2718, warning: null })
  assert.equal(await deps.fs.exists(LIB), true)
  // The path has a space: it reaches the launch command as one quoted argument, in sandbox mode.
  const expected = buildLaunchCommand({
    marimo: DEFAULT_MARIMO,
    mode: 'sandbox',
    port: 2718,
    tokenFile: TOKEN_FILE,
    notebook: `${LIB}/scratch.py`
  })
  assert.deepEqual(host.callsOf('terminal.create'), [
    { workspaceId: 'w1', title: 'marimo: scratch.py', command: expected }
  ])
  assert.ok(expected.includes(`'${LIB}/scratch.py'`))
  assert.ok(expected.includes("'--watch'"))
  assert.ok(expected.includes("'--sandbox' 'uv'"))
  assert.ok(!expected.includes('--no-sandbox'))
  const runtimes = host.data().storage.runtimes as Record<string, { notebook: string }>
  assert.equal(runtimes['2718'].notebook, `${LIB}/scratch.py`)
  assert.equal(deps.ran.length, 1, 'only the tab command')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const SKELETON = `import marimo

app = marimo.App()


@app.cell
def _():
    return


if __name__ == "__main__":
    app.run()
`

test('library.new writes a minimal marimo skeleton before launching, so the file is a notebook at once', async () => {
  const { host, worker, deps } = await mount()
  await worker.request('library.new', { name: 'scratch' })
  const text = await deps.fs.readText(`${LIB}/scratch.py`)
  assert.equal(text, SKELETON)
  assert.equal(isMarimoNotebook(text), true)
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('library.new with no marimo in the default env writes nothing, and a retry after creating it works', async () => {
  const { host, worker, deps } = await mount({ marimo: false })
  await assert.rejects(worker.request('library.new', { name: 'scratch' }), code('env_missing'))
  assert.equal(await deps.fs.exists(`${LIB}/scratch.py`), false, 'no orphan skeleton')
  assert.equal(await deps.fs.exists(LIB), false, 'no folder either')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  // The user creates the env, then tries again: the name is still free.
  await deps.fs.writeText(DEFAULT_MARIMO, '')
  const out = (await worker.request('library.new', { name: 'scratch' })) as { path: string }
  assert.equal(out.path, `${LIB}/scratch.py`)
  assert.equal(await deps.fs.readText(`${LIB}/scratch.py`), SKELETON)
  await worker.deactivate()
})

test('library.new rejects exists when the file appears after the check, and never overwrites it', async () => {
  const { host, worker, deps } = await mount()
  // The file shows up between the exists check and the write: the exclusive create must refuse.
  const realExists = deps.fs.exists
  deps.fs.exists = async (p) => (p === `${LIB}/scratch.py` ? false : realExists(p))
  await deps.fs.writeText(`${LIB}/scratch.py`, NB)
  await assert.rejects(worker.request('library.new', { name: 'scratch' }), code('exists'))
  assert.equal(await deps.fs.readText(`${LIB}/scratch.py`), NB)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('library.new uses the libraryPath setting, with ~ expanded', async () => {
  const { host, worker } = await mount({ settings: { libraryPath: '~/mine/' } })
  const out = (await worker.request('library.new', { name: 'x' })) as { path: string }
  assert.equal(out.path, '/home/u/mine/x.py')
  assert.ok((host.callsOf('terminal.create')[0] as { command: string }).command.includes("'/home/u/mine/x.py'"))
  await worker.deactivate()
})

test('library.new refuses an invalid name and starts nothing', async () => {
  const { host, worker, deps } = await mount()
  for (const name of ['my nb', '../x', '', 'a.py']) {
    await assert.rejects(worker.request('library.new', { name }), code('invalid_name'))
  }
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(await deps.fs.exists(LIB), false, 'the folder is not created either')
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  await worker.deactivate()
})

test('library.new for an existing file rejects exists and starts no terminal', async () => {
  const { host, worker, deps } = await mount({ files: { [`${LIB}/scratch.py`]: NB } })
  await assert.rejects(worker.request('library.new', { name: 'scratch' }), code('exists'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  assert.equal(await deps.fs.readText(`${LIB}/scratch.py`), NB, 'the file is untouched')
  await worker.deactivate()
})

test('library.new without marimo in the default env is env_missing and starts nothing', async () => {
  const { host, worker, deps } = await mount({ marimo: false })
  await assert.rejects(worker.request('library.new', { name: 'scratch' }), code('env_missing'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  await worker.deactivate()
})

test('library.new opens in the workspace that holds the library, else the focused one', async () => {
  const inside = await mount({ workspaces: [ws({ id: 'w9', path: '/home/u/Orca Marimo' })] })
  await inside.worker.request('library.new', { name: 'a' }).catch(() => {})
  assert.equal((inside.host.callsOf('terminal.create')[0] as { workspaceId: string }).workspaceId, 'w9')
  await inside.worker.deactivate()

  const none = await mount({ readContext: null })
  await assert.rejects(none.worker.request('library.new', { name: 'a' }), code('no_workspace'))
  assert.deepEqual(none.host.callsOf('terminal.create'), [])
  assert.equal(await none.deps.fs.exists(`${LIB}/a.py`), false, 'no orphan skeleton')
  assert.equal(await none.deps.fs.exists(LIB), false, 'no folder either')
  await none.worker.deactivate()
})

test('library.new refuses a library folder that is not an absolute path', async () => {
  const { host, worker } = await mount({ settings: { libraryPath: 'relative/lib' } })
  await assert.rejects(worker.request('library.new', { name: 'a' }), code('invalid_path'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

// ---- library.planCopy ----

test('planCopy makes a copy plan: no shell command, a display line, the copy warning, no envId', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB })) as CommandPlan
  assert.equal(plan.kind, 'copy')
  assert.equal(plan.envId, undefined)
  assert.deepEqual(plan.commands, [`copy /w/a.py → ${LIB}/a.py`])
  assert.deepEqual(plan.warnings, ['Relative data paths and local imports can break after a copy.'])
  assert.deepEqual(plan.copy, { src: '/w/a.py', dest: `${LIB}/a.py` })
  assert.ok(stored(host, plan), 'the plan is stored')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('a copy into a workspace, or a folder inside one, carries the project warning', async () => {
  const { worker } = await mount({
    files: { [`${LIB}/l.py`]: NB },
    workspaces: [ws({ id: 'w2', path: '/proj' })]
  })
  for (const destDir of ['/proj', '/proj/notebooks']) {
    const plan = (await worker.request('library.planCopy', { src: `${LIB}/l.py`, destDir })) as CommandPlan
    assert.deepEqual(plan.warnings, [
      'Relative data paths and local imports can break after a copy.',
      'This writes into a project.'
    ])
  }
  const other = (await worker.request('library.planCopy', { src: `${LIB}/l.py`, destDir: '/elsewhere' })) as CommandPlan
  assert.equal(other.warnings.length, 1)
  await worker.deactivate()
})

test('a copy into the library carries no project warning, even once the library is a workspace', async () => {
  const { worker } = await mount({
    workspaces: [ws(), ws({ id: 'wl', name: 'library', project: null, projectId: null, path: LIB })]
  })
  for (const destDir of [LIB, `${LIB}/sub`]) {
    const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir })) as CommandPlan
    assert.deepEqual(plan.warnings, ['Relative data paths and local imports can break after a copy.'], destDir)
  }
  // A project workspace still warns, and so does a library that sits inside one.
  const project = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: '/w/x' })) as CommandPlan
  assert.equal(project.warnings.length, 2)
  await worker.deactivate()
})

test('a library that sits inside a project workspace still carries the project warning', async () => {
  const { worker } = await mount({ workspaces: [ws({ id: 'wh', path: '/home/u/Orca Marimo' })] })
  const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB })) as CommandPlan
  assert.equal(plan.warnings.length, 2)
  await worker.deactivate()
})

test('planCopy to an existing target rejects exists and stores no plan', async () => {
  const { host, worker } = await mount({ files: { [`${LIB}/a.py`]: 'mine' } })
  await assert.rejects(worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB }), code('exists'))
  assert.equal(Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length, 0)
  await worker.deactivate()
})

test('planCopy refuses a relative src or destDir and a src that is not a marimo notebook', async () => {
  const { worker } = await mount({ files: { '/w/plain.py': 'print(1)' } })
  const bad = [
    { src: 'a.py', destDir: LIB },
    { src: '/w/a.py', destDir: 'lib' },
    { src: '/w/plain.py', destDir: LIB },
    { src: '/w/missing.py', destDir: LIB },
    { src: '/w', destDir: LIB }
  ]
  for (const input of bad) await assert.rejects(worker.request('library.planCopy', input), code('invalid_path'))
  await worker.deactivate()
})

// ---- plan.run for a copy ----

test('plan.run of a copy plan copies the file with Fs.copyFile: no terminal, no focused workspace needed', async () => {
  const { host, worker, deps } = await mount({ readContext: null })
  const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB })) as CommandPlan
  assert.deepEqual(await worker.request('plan.run', { id: plan.id }), { terminalId: null })
  assert.equal(await deps.fs.readText(`${LIB}/a.py`), NB)
  assert.equal(await deps.fs.readText('/w/a.py'), NB, 'the source stays')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(stored(host, plan), undefined, 'the plan is forgotten')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a target that appeared after planning rejects exists and copies nothing', async () => {
  const { host, worker, deps } = await mount()
  const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB })) as CommandPlan
  await deps.fs.writeText(`${LIB}/a.py`, 'someone else wrote this')
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('exists'))
  assert.equal(await deps.fs.readText(`${LIB}/a.py`), 'someone else wrote this')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('a copy whose source vanished after planning is invalid_path and creates nothing', async () => {
  const { worker, deps } = await mount()
  const plan = (await worker.request('library.planCopy', { src: '/w/a.py', destDir: LIB })) as CommandPlan
  await deps.fs.remove('/w/a.py')
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('invalid_path'))
  assert.equal(await deps.fs.exists(`${LIB}/a.py`), false)
  await worker.deactivate()
})

// ---- planRegister / planGitInit / status ----

test('planRegister: orca repo add through the resolved binary, every path quoted', async () => {
  const { worker } = await mount({ files: { [`${LIB}/l.py`]: NB } })
  const plan = (await worker.request('library.planRegister', {})) as CommandPlan
  assert.equal(plan.kind, 'repo-add')
  assert.deepEqual(plan.commands, [joinCommand(['/orca/bin/orca', 'repo', 'add', '--path', LIB, '--kind', 'folder'])])
  assert.ok(plan.commands[0].startsWith("'/orca/bin/orca'"), 'never a bare orca')
  await worker.deactivate()
})

test('planRegister makes the folder first when it does not exist yet', async () => {
  const { worker } = await mount()
  const plan = (await worker.request('library.planRegister', {})) as CommandPlan
  assert.deepEqual(plan.commands, [
    joinCommand(['mkdir', '-p', LIB]),
    joinCommand(['/orca/bin/orca', 'repo', 'add', '--path', LIB, '--kind', 'folder'])
  ])
  await worker.deactivate()
})

test('planRegister with no resolved orca binary refuses with a message, not a bare orca', async () => {
  const { host, worker } = await mount({ overrides: { orcaBin: async () => null } })
  await assert.rejects(
    worker.request('library.planRegister', {}),
    (e: unknown) => code('orca_missing')(e) && /Orca CLI/.test(String((e as Error).message))
  )
  assert.equal(Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length, 0)
  await worker.deactivate()
})

test('planRegister refuses when the library is already a workspace', async () => {
  const { worker } = await mount({ workspaces: [ws({ id: 'lib', kind: 'folder', path: LIB })] })
  await assert.rejects(worker.request('library.planRegister', {}), code('exists'))
  await worker.deactivate()
})

test('planGitInit: git -C <library> init, quoted; refuses when .git exists', async () => {
  const { worker } = await mount({ files: { [`${LIB}/l.py`]: NB } })
  const plan = (await worker.request('library.planGitInit', {})) as CommandPlan
  assert.equal(plan.kind, 'git-init')
  assert.deepEqual(plan.commands, [joinCommand(['git', '-C', LIB, 'init'])])
  await worker.deactivate()

  const done = await mount({ files: { [`${LIB}/.git/HEAD`]: 'ref' } })
  await assert.rejects(done.worker.request('library.planGitInit', {}), code('exists'))
  await done.worker.deactivate()
})

test('planGitInit makes the folder first when it does not exist yet', async () => {
  const { worker } = await mount()
  const plan = (await worker.request('library.planGitInit', {})) as CommandPlan
  assert.deepEqual(plan.commands, [joinCommand(['mkdir', '-p', LIB]), joinCommand(['git', '-C', LIB, 'init'])])
  await worker.deactivate()
})

test('library.status: the path, whether a workspace sits on it, and whether it has .git', async () => {
  const none = await mount()
  assert.deepEqual(await none.worker.request('library.status', {}), { path: LIB, registered: false, git: false })
  await none.worker.deactivate()

  const both = await mount({
    workspaces: [ws(), ws({ id: 'lib', kind: 'folder', path: LIB }), ws({ id: 'r', path: LIB, hostId: 'ssh:x' })],
    files: { [`${LIB}/.git/HEAD`]: 'ref' }
  })
  assert.deepEqual(await both.worker.request('library.status', {}), { path: LIB, registered: true, git: true })
  await both.worker.deactivate()

  // A workspace merely inside the library, or on another host, is not the library.
  const inner = await mount({ workspaces: [ws({ path: `${LIB}/sub` }), ws({ id: 'r', path: LIB, hostId: 'ssh:x' })] })
  assert.equal(((await inner.worker.request('library.status', {})) as { registered: boolean }).registered, false)
  await inner.worker.deactivate()
})

test('workspaces.list: the local workspaces a notebook can be copied to', async () => {
  const { worker } = await mount({
    workspaces: [ws(), ws({ id: 'w2', name: 'x', project: null, path: '/x' }), ws({ id: 'r', hostId: 'ssh:x' })]
  })
  assert.deepEqual(await worker.request('workspaces.list', {}), {
    workspaces: [
      { id: 'w1', name: 'w', project: 'proj', path: '/w' },
      { id: 'w2', name: 'x', project: null, path: '/x' }
    ]
  })
  await worker.deactivate()
})
