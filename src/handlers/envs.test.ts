import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandPlan, EnvRecord } from '../protocol'
import { recordedCommand } from '../core/plan-record'
import { joinCommand } from '../core/shell'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'
import type { RunResult } from '../worker/runner'

const DEFAULT_MARIMO = joinCommand(['/home/u/.orca-marimo/envs/default/bin/marimo', '--version'])
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })
const EXISTING: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }

async function mount(
  opts: {
    storage?: Record<string, unknown>
    settings?: Record<string, string>
    results?: Record<string, unknown>
    files?: Record<string, string>
    commands?: Record<string, RunResult>
  } = {}
) {
  const host = mockHost({
    results: { 'terminal.create': { terminalId: 't1' }, ...opts.results },
    storage: opts.storage as never,
    settings: opts.settings
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWith(orca, (deps = fakeDeps({ orca, files: opts.files, commands: opts.commands })))
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || String(e).includes(c)

test('envs.list always has the default env first, with marimo version or null', async () => {
  const { worker } = await mount({
    storage: { envs: [EXISTING] },
    commands: { [DEFAULT_MARIMO]: ok('0.25.2\n') }
  })
  const out = (await worker.request('envs.list', {})) as { envs: { id: string; marimoVersion: string | null; kind: string }[]; projectEnv: string | null }
  assert.deepEqual(out.envs.map((e) => [e.id, e.kind, e.marimoVersion]), [
    ['default', 'plugin', '0.25.2'],
    ['existing:ab', 'existing', null]
  ])
  assert.equal(out.projectEnv, null)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('envs.list puts the default env under the envRoot setting', async () => {
  const { worker } = await mount({ settings: { envRoot: '~/my-envs' } })
  const out = (await worker.request('envs.list', {})) as { envs: { path: string }[] }
  assert.equal(out.envs[0]!.path, '/home/u/my-envs/default')
  await worker.deactivate()
})

test('a relative envRoot setting is invalid_path, for a plan and for the list', async () => {
  for (const envRoot of ['relative/envs', '-x']) {
    const { worker } = await mount({ settings: { envRoot } })
    await assert.rejects(
      worker.request('envs.planCreate', { name: 'data', python: '3.12', packages: [] }),
      (e: unknown) => code('invalid_path')(e) && (e as Error).message.includes(`(it is "${envRoot}")`)
    )
    await assert.rejects(worker.request('envs.list', {}), code('invalid_path'))
    await worker.deactivate()
  }
})

test('envs.list puts a stored default env first', async () => {
  const stored: EnvRecord = { id: 'default', name: 'default', path: '/home/u/.orca-marimo/envs/default', kind: 'plugin', allowChanges: false }
  const { worker } = await mount({ storage: { envs: [EXISTING, stored] } })
  const out = (await worker.request('envs.list', {})) as { envs: { id: string }[] }
  assert.deepEqual(out.envs.map((e) => e.id), ['default', 'existing:ab'])
  await worker.deactivate()
})

test('envs.list reports the chosen env of the given project', async () => {
  const { worker } = await mount({ storage: { envs: [EXISTING], projectEnvs: { p1: 'existing:ab' } } })
  const a = (await worker.request('envs.list', { projectId: 'p1' })) as { projectEnv: string | null }
  const b = (await worker.request('envs.list', { projectId: 'p2' })) as { projectEnv: string | null }
  assert.equal(a.projectEnv, 'existing:ab')
  assert.equal(b.projectEnv, null)
  await worker.deactivate()
})

test('envs.planCreate builds the plan under envRoot, stores it and runs nothing', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('envs.planCreate', {
    name: 'data',
    python: '3.12',
    packages: ['polars', ' ', 'pandas>=2']
  })) as CommandPlan
  assert.equal(plan.id, 'tok')
  assert.equal(plan.kind, 'env-create')
  assert.equal(plan.title, 'Create env data')
  assert.deepEqual(plan.commands, [
    "'uv' 'venv' '--no-project' '--no-config' '/home/u/.orca-marimo/envs/data' '--python' '3.12'",
    "'uv' 'pip' 'install' '--no-config' '-p' '/home/u/.orca-marimo/envs/data' 'marimo[recommended]' 'polars' 'pandas>=2'"
  ])
  assert.deepEqual(plan.warnings, ['Downloads marimo and the packages from PyPI'])
  assert.ok(!plan.commands.some((c) => c.includes('--clear')), 'a first create does not clear')
  assert.deepEqual(plan.record, {
    id: 'data',
    name: 'data',
    path: '/home/u/.orca-marimo/envs/data',
    kind: 'plugin',
    allowChanges: false
  })
  assert.deepEqual(host.data().storage['plans:tok'], plan)
  assert.equal(host.data().storage.envs, undefined, 'the record is saved only when the plan runs')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('envs.planCreate allows the name default', async () => {
  const { worker } = await mount()
  const plan = (await worker.request('envs.planCreate', { name: 'default' })) as CommandPlan
  assert.equal(plan.record?.id, 'default')
  assert.equal(plan.commands[0], "'uv' 'venv' '--no-project' '--no-config' '/home/u/.orca-marimo/envs/default'")
  await worker.deactivate()
})

test('envs.planCreate rejects bad names, pythons and packages with invalid_name', async () => {
  const { host, worker } = await mount()
  for (const input of [
    { name: 'My Env' },
    { name: '../x' },
    { name: '' },
    { name: 'ok', python: '--evil' },
    { name: 'ok', python: '3 12' },
    { name: 'ok', packages: ['-r evil'] }
  ]) {
    await assert.rejects(worker.request('envs.planCreate', input), code('invalid_name'))
  }
  assert.equal(Object.keys(host.data().storage).length, 0)
  await worker.deactivate()
})

test('envs.planCreate refuses a folder that exists without a plugin record', async () => {
  const { worker } = await mount({ files: { '/home/u/.orca-marimo/envs/data/pyvenv.cfg': '' } })
  await assert.rejects(worker.request('envs.planCreate', { name: 'data' }), code('exists'))
  await worker.deactivate()
})

test('envs.planCreate may re-create an env whose plugin record exists', async () => {
  const rec = { id: 'data', name: 'data', path: '/home/u/.orca-marimo/envs/data', kind: 'plugin', allowChanges: false }
  const { worker } = await mount({
    storage: { envs: [rec] },
    files: { '/home/u/.orca-marimo/envs/data/pyvenv.cfg': '' }
  })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  assert.equal(plan.record?.id, 'data')
  assert.equal(plan.commands[0], "'uv' 'venv' '--no-project' '--no-config' '--clear' '/home/u/.orca-marimo/envs/data'")
  assert.ok(plan.warnings.includes('Replaces the existing env'))
  await worker.deactivate()
})

test('envs.planCreate refuses a folder that exists when the record with that id points elsewhere', async () => {
  // The envRoot setting changed: the record is for the old path, so --clear must not wipe the new one.
  const rec = { id: 'data', name: 'data', path: '/old/envs/data', kind: 'plugin', allowChanges: false }
  const { worker } = await mount({
    storage: { envs: [rec] },
    files: { '/home/u/.orca-marimo/envs/data/pyvenv.cfg': '' }
  })
  await assert.rejects(worker.request('envs.planCreate', { name: 'data' }), code('exists'))
  await worker.deactivate()
})

test('envs.planCreate with a record for another path and a free new path is a plain create', async () => {
  const rec = { id: 'data', name: 'data', path: '/old/envs/data', kind: 'plugin', allowChanges: false }
  const { worker } = await mount({ storage: { envs: [rec] } })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  assert.ok(!plan.commands.some((c) => c.includes('--clear')))
  assert.ok(!plan.warnings.includes('Replaces the existing env'))
  assert.equal(plan.record?.path, '/home/u/.orca-marimo/envs/data')
  await worker.deactivate()
})

test('envs.planCreate will not replace a locked record with the same id', async () => {
  const { worker } = await mount({ storage: { envs: [{ ...EXISTING, id: 'data' }] } })
  await assert.rejects(worker.request('envs.planCreate', { name: 'data' }), code('env_locked'))
  await worker.deactivate()
})

test('envs.addExisting records a folder with bin/marimo as a locked existing env', async () => {
  const { host, worker } = await mount({ files: { '/home/u/work/.venv/bin/marimo': '' } })
  const { env } = (await worker.request('envs.addExisting', { path: '~/work/.venv/' })) as { env: EnvRecord }
  assert.deepEqual(env, {
    id: 'existing:tok',
    name: 'work/.venv',
    path: '/home/u/work/.venv',
    kind: 'existing',
    allowChanges: false
  })
  assert.deepEqual(host.data().storage.envs, [env])
  const again = (await worker.request('envs.addExisting', { path: '/home/u/work/.venv' })) as { env: EnvRecord }
  assert.deepEqual(again.env, env)
  assert.deepEqual(host.data().storage.envs, [env], 'the same path is not recorded twice')
  await worker.deactivate()
})

test('envs.addExisting refuses a folder without bin/marimo', async () => {
  const { host, worker } = await mount({ files: { '/p/.venv/bin/python': '' } })
  await assert.rejects(worker.request('envs.addExisting', { path: '/p/.venv' }), code('env_missing'))
  assert.equal(host.data().storage.envs, undefined)
  await worker.deactivate()
})

test('envs.setAllowChanges flips the flag of an existing env and persists it', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  const { env } = (await worker.request('envs.setAllowChanges', { id: 'existing:ab', allow: true })) as { env: EnvRecord }
  assert.equal(env.allowChanges, true)
  assert.deepEqual(host.data().storage.envs, [{ ...EXISTING, allowChanges: true }])
  await assert.rejects(worker.request('envs.setAllowChanges', { id: 'nope', allow: true }), code('env_missing'))
  await worker.deactivate()
})

test('envs.setAllowChanges leaves plugin envs alone', async () => {
  const { host, worker } = await mount()
  const { env } = (await worker.request('envs.setAllowChanges', { id: 'default', allow: true })) as { env: EnvRecord }
  assert.equal(env.kind, 'plugin')
  assert.equal(env.allowChanges, false)
  assert.equal(host.data().storage.envs, undefined)
  await worker.deactivate()
})

test('envs.chooseForProject stores the choice, clears it with null and refuses an unknown env', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  assert.deepEqual(await worker.request('envs.chooseForProject', { projectId: 'p1', envId: 'existing:ab' }), {
    projectEnv: 'existing:ab'
  })
  assert.deepEqual(host.data().storage.projectEnvs, { p1: 'existing:ab' })
  await assert.rejects(worker.request('envs.chooseForProject', { projectId: 'p1', envId: 'nope' }), code('env_missing'))
  assert.deepEqual(await worker.request('envs.chooseForProject', { projectId: 'p1', envId: null }), { projectEnv: null })
  assert.deepEqual(host.data().storage.projectEnvs, {})
  assert.deepEqual(await worker.request('envs.chooseForProject', { projectId: 'p1', envId: 'default' }), {
    projectEnv: 'default'
  })
  await worker.deactivate()
})

const FOCUSED = { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] }
const LOCAL_LIST = { workspaces: [{ id: 'w1', kind: 'worktree', name: 'w', project: 'p', projectId: 'p1', path: '/w', branch: 'main', hostId: 'local' }], truncated: false }

test('plan.run opens the plan in a terminal of the focused workspace and records a created env', async () => {
  const { host, worker } = await mount({ results: { 'workspace.readContext': FOCUSED, 'workspace.list': LOCAL_LIST } })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  assert.deepEqual(await worker.request('plan.run', { id: plan.id }), { terminalId: 't1' })
  const [call] = host.callsOf('terminal.create') as { workspaceId: string; title: string; command: string }[]
  assert.equal(call!.workspaceId, 'w1')
  assert.equal(call!.title, 'Create env data')
  assert.equal(call!.command, recordedCommand(plan.commands, `/home/u/.orca-marimo/results/${plan.id}`))
  assert.deepEqual(host.data().storage.envs, [plan.record])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('plan.run without a focused workspace rejects no_workspace and keeps the plan', async () => {
  const { host, worker } = await mount({ results: { 'workspace.readContext': null } })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('no_workspace'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.ok(host.data().storage[`plans:${plan.id}`])
  await worker.deactivate()
})

test('plan.run with a remote workspace focused rejects no_workspace: no terminal, no record, plan kept', async () => {
  const remote = { workspaces: [{ ...LOCAL_LIST.workspaces[0]!, hostId: 'ssh:box' }], truncated: false }
  const { host, worker } = await mount({ results: { 'workspace.readContext': FOCUSED, 'workspace.list': remote } })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('no_workspace'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(host.data().storage.envs, undefined)
  assert.ok(host.data().storage[`plans:${plan.id}`])
  await worker.deactivate()
})

test('plan.cancel forgets the stored plan', async () => {
  const { host, worker } = await mount({ results: { 'workspace.readContext': FOCUSED } })
  const plan = (await worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  assert.deepEqual(await worker.request('plan.cancel', { id: plan.id }), { ok: true })
  assert.equal(host.data().storage[`plans:${plan.id}`], undefined)
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('plan_unknown'))
  await worker.deactivate()
})

test('workspace.current gives the focused workspace and its project', async () => {
  const list = {
    workspaces: [{ id: 'w1', kind: 'worktree', name: 'w', path: '/w', branch: 'main', hostId: 'local', projectId: 'p1' }],
    truncated: false
  }
  const { worker } = await mount({ results: { 'workspace.readContext': FOCUSED, 'workspace.list': list } })
  assert.deepEqual(await worker.request('workspace.current', {}), { workspaceId: 'w1', projectId: 'p1' })
  await worker.deactivate()
  const none = await mount({ results: { 'workspace.readContext': null, 'workspace.list': list } })
  assert.deepEqual(await none.worker.request('workspace.current', {}), { workspaceId: null, projectId: null })
  await none.worker.deactivate()
})

// --- the workspace's own .venv ---

const VENV = '/w/.venv'
const withVenv = (files: Record<string, string>, storage: Record<string, unknown> = {}) =>
  mount({ results: { 'workspace.readContext': FOCUSED, 'workspace.list': LOCAL_LIST }, files, storage })
const listed = async (worker: Awaited<ReturnType<typeof mount>>['worker']) =>
  (await worker.request('envs.list', { projectId: 'p1', workspaceId: 'w1' })) as { workspaceEnv: unknown; suggestion: unknown }

test('envs.list suggests the workspace .venv, says when it lacks marimo, and never runs anything in it', async () => {
  const none = await withVenv({})
  assert.equal((await listed(none.worker)).suggestion, null)
  await none.worker.deactivate()
  const bare = await withVenv({ [`${VENV}/bin/python`]: '' })
  assert.deepEqual((await listed(bare.worker)).suggestion, { workspaceId: 'w1', path: VENV, hasMarimo: false })
  await assert.rejects(bare.worker.request('envs.useVenv', { workspaceId: 'w1' }), code('env_missing'))
  await bare.worker.deactivate()
  const { worker, deps } = await withVenv({ [`${VENV}/bin/python`]: '', [`${VENV}/bin/marimo`]: '' })
  assert.deepEqual((await listed(worker)).suggestion, { workspaceId: 'w1', path: VENV, hasMarimo: true })
  assert.ok(!deps.ran.some((c) => c.includes(VENV)))
  await worker.deactivate()
})

test('envs.useVenv records it locked and picks it for that workspace; clearing goes back to the project env', async () => {
  const { host, worker } = await withVenv({ [`${VENV}/bin/python`]: '', [`${VENV}/bin/marimo`]: '' }, { projectEnvs: { p1: 'default' } })
  const { env } = (await worker.request('envs.useVenv', { workspaceId: 'w1' })) as { env: EnvRecord }
  assert.deepEqual([env.path, env.kind, env.allowChanges, env.name], [VENV, 'existing', false, 'w/.venv'])
  assert.deepEqual(host.data().storage.workspaceEnvs, { w1: env.id })
  assert.deepEqual(host.data().storage.projectEnvs, { p1: 'default' }, 'other worktrees of the project are untouched')
  const after = await listed(worker)
  assert.equal(after.workspaceEnv, env.id)
  assert.equal(after.suggestion, null)
  await worker.request('envs.clearForWorkspace', { workspaceId: 'w1' })
  assert.deepEqual(host.data().storage.workspaceEnvs, {})
  await worker.request('envs.useVenv', { workspaceId: 'w1' })
  assert.equal((host.data().storage.envs as unknown[]).length, 1, 'the same folder is not recorded twice')
  await assert.rejects(worker.request('envs.useVenv', { workspaceId: 'nope' }), code('env_missing'))
  await worker.deactivate()
})

test('forgetting an env drops the workspace choices of it too', async () => {
  const { host, worker } = await withVenv({}, { envs: [EXISTING], workspaceEnvs: { w1: EXISTING.id, w2: 'default' } })
  await worker.request('envs.forget', { envId: EXISTING.id })
  assert.deepEqual(host.data().storage.workspaceEnvs, { w2: 'default' })
  await worker.deactivate()
})
