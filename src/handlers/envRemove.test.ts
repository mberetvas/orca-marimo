import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandPlan, EnvRecord, StoredRuntime } from '../protocol'
import { recordedCommand } from '../core/plan-record'
import { joinCommand } from '../core/shell'
import { activateWith } from '../worker'
import { fakeDeps, finishRun } from '../worker/fake-deps'
import type { RunResult } from '../worker/runner'

// Removing a plugin env (plan, then Confirm) and forgetting an existing one. Only the fake fs and
// runner are used: nothing here touches a real folder.

const ROOT = '/home/u/.orca-marimo/envs'
const RESULTS = '/home/u/.orca-marimo/results'
const SPACED_ROOT = '/home/u/My Envs'
const plugin = (id: string, path = `${ROOT}/${id}`): EnvRecord => ({ id, name: id, path, kind: 'plugin', allowChanges: false })
const DATA = plugin('data')
const EXISTING: EnvRecord = { id: 'existing:ab', name: 'proj/.venv', path: '/p/.venv', kind: 'existing', allowChanges: true }
const WARNING = (path: string) => `Deletes ${path} and everything installed in it. This cannot be undone.`

const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })
const TOKEN = '/home/u/.orca-marimo/run/2718.token'
const runtime = (envId?: string): StoredRuntime => ({
  port: 2718,
  notebook: '/w/a.py',
  terminalId: 't9',
  workspaceId: 'w1',
  tokenFile: TOKEN,
  url: 'http://localhost:2718?access_token=x',
  startedAt: 1,
  ...(envId !== undefined ? { envId } : {})
})
/** ps and lsof showing the server of `runtime()` live on port 2718. */
const LIVE = {
  [PS_CMD]: ok(`  4242 ${ROOT}/data/bin/marimo edit --port 2718 --token-password-file ${TOKEN} /w/a.py\n`),
  [LSOF_CMD]: ok('p4242\nf5\nn127.0.0.1:2718\n')
}

async function mount(
  opts: {
    storage?: Record<string, unknown>
    settings?: Record<string, string>
    files?: Record<string, string>
    links?: Record<string, string>
    commands?: Record<string, RunResult>
    results?: Record<string, unknown>
  } = {}
) {
  const host = mockHost({
    results: {
      'terminal.create': { terminalId: 't1' },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'worktree', name: 'w', project: 'p', projectId: 'p1', path: '/w', branch: 'main', hostId: 'local' }],
        truncated: false
      },
      ...opts.results
    },
    storage: { envs: [DATA], ...opts.storage } as never,
    settings: opts.settings
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWith(
          orca,
          (deps = fakeDeps({
            orca,
            files: { [`${ROOT}/data/pyvenv.cfg`]: 'home = /x', ...opts.files },
            links: opts.links,
            commands: opts.commands
          }))
        )
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const stored = (host: ReturnType<typeof mockHost>) => host.data().storage.envs as EnvRecord[]

test('envs.planRemove: an rm plan with the exact warning; nothing runs before Confirm', async () => {
  const { host, worker, deps } = await mount()
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  assert.equal(plan.kind, 'remove-env')
  assert.equal(plan.envId, 'data')
  assert.equal(plan.title, 'Remove env data')
  assert.deepEqual(plan.commands, [`rm -rf -- '${ROOT}/data'`])
  assert.deepEqual(plan.warnings, [WARNING(`${ROOT}/data`)])
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran, [], 'no runtime names this env, so not even ps runs')
  assert.deepEqual(stored(host), [DATA])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('envs.planRemove quotes a path with a space (and a quote) as one shell word', async () => {
  const env = plugin('data', `${SPACED_ROOT}/data`)
  const { worker } = await mount({
    settings: { envRoot: '~/My Envs' },
    storage: { envs: [env] },
    files: { [`${SPACED_ROOT}/data/bin/python`]: '' }
  })
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  assert.deepEqual(plan.commands, [`rm -rf -- '/home/u/My Envs/data'`])
  assert.deepEqual(plan.warnings, [WARNING('/home/u/My Envs/data')])
  await worker.deactivate()

  const quoted = plugin('data', `/home/u/it's/data`)
  const second = await mount({
    settings: { envRoot: "/home/u/it's" },
    storage: { envs: [quoted] },
    files: { "/home/u/it's/data/pyvenv.cfg": '' }
  })
  const p2 = (await second.worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  assert.deepEqual(p2.commands, [`rm -rf -- '/home/u/it'\\''s/data'`])
  await second.worker.deactivate()
})

test('envs.planRemove refuses invalid_path: outside envRoot, envRoot itself, a symlink out, no venv markers, missing folder', async () => {
  const cases: { name: string; env: EnvRecord; files?: Record<string, string>; links?: Record<string, string> }[] = [
    { name: 'outside', env: plugin('data', '/other/data'), files: { '/other/data/pyvenv.cfg': '' } },
    { name: 'sibling prefix', env: plugin('data', `${ROOT}-evil/data`), files: { [`${ROOT}-evil/data/pyvenv.cfg`]: '' } },
    { name: 'dot-dot', env: plugin('data', `${ROOT}/../data`), files: { '/home/u/.orca-marimo/data/pyvenv.cfg': '' } },
    { name: 'root itself', env: plugin('data', ROOT), files: { [`${ROOT}/pyvenv.cfg`]: '' } },
    {
      name: 'symlink out',
      env: plugin('link'),
      links: { [`${ROOT}/link`]: '/outside/venv' },
      files: { '/outside/venv/pyvenv.cfg': '' }
    },
    { name: 'no markers', env: plugin('bare'), files: { [`${ROOT}/bare/lib/x.py`]: '' } },
    { name: 'missing folder', env: plugin('gone') }
  ]
  for (const c of cases) {
    const { host, worker } = await mount({ storage: { envs: [c.env] }, files: c.files, links: c.links })
    await assert.rejects(worker.request('envs.planRemove', { envId: c.env.id }), code('invalid_path'))
    assert.equal(
      Object.keys(host.data().storage).some((k) => k.startsWith('plans:')),
      false,
      `${c.name}: no plan is saved`
    )
    await worker.deactivate()
  }
})

test('envs.planRemove: bin/python alone is enough; a symlinked parent that stays inside envRoot is fine', async () => {
  const { worker } = await mount({
    storage: { envs: [plugin('py'), plugin('nested', `${ROOT}/sub/nested`)] },
    files: { [`${ROOT}/py/bin/python`]: '', [`${ROOT}/real/nested/pyvenv.cfg`]: '' },
    links: { [`${ROOT}/sub`]: `${ROOT}/real` }
  })
  assert.equal(((await worker.request('envs.planRemove', { envId: 'py' })) as CommandPlan).kind, 'remove-env')
  assert.equal(((await worker.request('envs.planRemove', { envId: 'nested' })) as CommandPlan).kind, 'remove-env')
  await worker.deactivate()
})

test('envs.planRemove refuses a path whose own last component is a symlink, even one that stays inside envRoot', async () => {
  const { host, worker } = await mount({
    storage: { envs: [plugin('inside'), plugin('slash', `${ROOT}/real/`)] },
    files: { [`${ROOT}/real/pyvenv.cfg`]: '' },
    links: { [`${ROOT}/inside`]: `${ROOT}/real` }
  })
  await assert.rejects(worker.request('envs.planRemove', { envId: 'inside' }), code('invalid_path'))
  await assert.rejects(worker.request('envs.planRemove', { envId: 'slash' }), code('invalid_path'))
  assert.equal(Object.keys(host.data().storage).some((k) => k.startsWith('plans:')), false)
  await worker.deactivate()
})

test('envs.planRemove refuses an existing env (use Forget), and an env that is not stored (the virtual default)', async () => {
  const { worker } = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(worker.request('envs.planRemove', { envId: 'existing:ab' }), code('not_owned'))
  await assert.rejects(worker.request('envs.planRemove', { envId: 'default' }), code('env_missing'))
  await assert.rejects(worker.request('envs.planRemove', { envId: 'nope' }), code('env_missing'))
  await worker.deactivate()
})

test('plan.run of a remove plan: rm in a terminal; the record, project choices and snapshot go once the folder is gone', async () => {
  const { host, worker, deps } = await mount({
    storage: {
      envs: [DATA, EXISTING],
      projectEnvs: { p1: 'data', p2: 'existing:ab', p3: 'data' },
      'snapshot:data': { at: 5, freeze: 'polars==1\n' },
      'snapshot:existing:ab': { at: 6, freeze: 'x==1\n' }
    }
  })
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  assert.deepEqual(await worker.request('plan.run', { id: plan.id }), { terminalId: 't1' })
  assert.deepEqual(host.callsOf('terminal.create'), [
    { workspaceId: 'w1', title: 'Remove env data', command: recordedCommand([`rm -rf -- '${ROOT}/data'`], `${RESULTS}/${plan.id}`) }
  ])
  assert.deepEqual(host.data().storage.envs, [DATA, EXISTING], 'nothing is forgotten while rm runs')
  await finishRun(deps, plan.id, ['done'], `${ROOT}/data`)
  await worker.request('plan.wait', {})
  const storage = host.data().storage
  assert.deepEqual(storage.envs, [EXISTING])
  assert.deepEqual(storage.projectEnvs, { p2: 'existing:ab' })
  assert.equal(storage['snapshot:data'], undefined)
  assert.deepEqual(storage['snapshot:existing:ab'], { at: 6, freeze: 'x==1\n' })
  assert.equal(storage[`plans:${plan.id}`], undefined)
  await worker.deactivate()
})

test('plan.run of a remove plan keeps the record when the terminal cannot be created', async () => {
  const { host, worker } = await mount({
    storage: { projectEnvs: { p1: 'data' } },
    results: {
      'terminal.create': () => {
        throw hostError('action_failed', 'no terminal')
      }
    }
  })
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  await assert.rejects(worker.request('plan.run', { id: plan.id }))
  assert.deepEqual(stored(host), [DATA])
  assert.deepEqual(host.data().storage.projectEnvs, { p1: 'data' })
  await worker.deactivate()
})

test('plan.run re-checks: a folder swapped for a symlink out of envRoot after planning is refused, nothing runs', async () => {
  const { host, worker, deps } = await mount({ files: { '/outside/venv/pyvenv.cfg': '' } })
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  await deps.fs.remove(`${ROOT}/data`)
  deps.links.set(`${ROOT}/data`, '/outside/venv')
  await assert.rejects(worker.request('plan.run', { id: plan.id }), code('invalid_path'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(stored(host), [DATA])
  assert.equal(await deps.fs.exists('/outside/venv/pyvenv.cfg'), true)
  await worker.deactivate()
})

test('plan.run re-checks: markers gone, or the record now points elsewhere, is refused', async () => {
  {
    const { host, worker, deps } = await mount()
    const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
    await deps.fs.remove(`${ROOT}/data/pyvenv.cfg`)
    await deps.fs.writeText(`${ROOT}/data/notes.txt`, 'mine')
    await assert.rejects(worker.request('plan.run', { id: plan.id }), code('invalid_path'))
    assert.deepEqual(host.callsOf('terminal.create'), [])
    await worker.deactivate()
  }
  {
    const { host, worker, deps } = await mount({ files: { [`${ROOT}/other/pyvenv.cfg`]: '' } })
    const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
    await deps.orca.storage.set('envs', [plugin('data', `${ROOT}/other`)] as never)
    await assert.rejects(worker.request('plan.run', { id: plan.id }), code('invalid_path'))
    assert.deepEqual(host.callsOf('terminal.create'), [])
    await worker.deactivate()
  }
})

test('env_in_use: an owned running server started with the env blocks plan, run and forget', async () => {
  {
    const { host, worker } = await mount({ storage: { runtimes: { '2718': runtime('data') } }, commands: LIVE })
    await assert.rejects(worker.request('envs.planRemove', { envId: 'data' }), code('env_in_use'))
    assert.deepEqual(host.callsOf('terminal.create'), [])
    await worker.deactivate()
  }
  {
    // Started after the plan was made: the run refuses.
    const { host, worker, deps } = await mount({ commands: LIVE })
    const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
    await deps.orca.storage.set('runtimes', { '2718': runtime('data') } as never)
    await assert.rejects(worker.request('plan.run', { id: plan.id }), code('env_in_use'))
    assert.deepEqual(host.callsOf('terminal.create'), [])
    assert.deepEqual(stored(host), [DATA])
    await worker.deactivate()
  }
  {
    const { host, worker } = await mount({
      storage: { envs: [EXISTING], runtimes: { '2718': runtime('existing:ab') } },
      commands: LIVE
    })
    await assert.rejects(worker.request('envs.forget', { envId: 'existing:ab' }), code('env_in_use'))
    assert.deepEqual(stored(host), [EXISTING])
    await worker.deactivate()
  }
})

test('not in use: a stopped server, or another env (a record with an env: ps is not run for it)', async () => {
  // Stopped: stored but nothing listens, and older than the start window.
  const stopped = await mount({
    storage: { runtimes: { '2718': runtime('data') } },
    commands: { [PS_CMD]: ok(''), [LSOF_CMD]: ok('') }
  })
  assert.equal(((await stopped.worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan).kind, 'remove-env')
  await stopped.worker.deactivate()

  const { worker, deps } = await mount({ storage: { runtimes: { '2718': runtime('other') } }, commands: LIVE })
  assert.equal(((await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan).kind, 'remove-env')
  assert.deepEqual(deps.ran, [], 'no runtime names this env: ps is not run')
  await worker.deactivate()
})

test('an old runtime record without envId: in use when its live server runs from <env path>/bin/', async () => {
  // The server of the old record is live and its command is the env's marimo.
  const used = await mount({ storage: { runtimes: { '2718': runtime() } }, commands: LIVE })
  await assert.rejects(used.worker.request('envs.planRemove', { envId: 'data' }), code('env_in_use'))
  assert.deepEqual(used.host.callsOf('terminal.create'), [])
  await used.worker.deactivate()

  // The same through a python in the env.
  const py = await mount({
    storage: { runtimes: { '2718': runtime() } },
    commands: { ...LIVE, [PS_CMD]: ok(`  4242 ${ROOT}/data/bin/python -m marimo edit --port 2718 --token-password-file ${TOKEN} /w/a.py\n`) }
  })
  await assert.rejects(py.worker.request('envs.planRemove', { envId: 'data' }), code('env_in_use'))
  await py.worker.deactivate()

  const cases: Record<string, Record<string, RunResult>> = {
    'a server of another env': {
      ...LIVE,
      [PS_CMD]: ok(`  4242 ${ROOT}/other/bin/marimo edit --port 2718 --token-password-file ${TOKEN} /w/a.py\n`)
    },
    'a sibling folder with the same prefix': {
      ...LIVE,
      [PS_CMD]: ok(`  4242 ${ROOT}/data2/bin/marimo edit --port 2718 --token-password-file ${TOKEN} /w/a.py\n`)
    },
    'the env path only inside the arguments': {
      ...LIVE,
      [PS_CMD]: ok(`  4242 /usr/bin/marimo edit --port 2718 --token-password-file ${TOKEN} ${ROOT}/data/bin/x.py\n`)
    },
    'another token file on that port': {
      ...LIVE,
      [PS_CMD]: ok(`  4242 ${ROOT}/data/bin/marimo edit --port 2718 --token-password-file /x/other.token /w/a.py\n`)
    },
    'a stopped server': { [PS_CMD]: ok(''), [LSOF_CMD]: ok('') }
  }
  for (const [name, commands] of Object.entries(cases)) {
    const { worker } = await mount({ storage: { runtimes: { '2718': { ...runtime(), startedAt: -1_000_000 } } }, commands })
    assert.equal(((await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan).kind, 'remove-env', name)
    await worker.deactivate()
  }
})

test('envInUse refuses with runtime_check_failed when ps or lsof cannot run', async () => {
  for (const [name, commands] of Object.entries({
    'ps missing': { [LSOF_CMD]: ok('') },
    'lsof missing': { [PS_CMD]: ok('') }
  } as Record<string, Record<string, RunResult>>)) {
    for (const r of [runtime('data'), runtime()]) {
      const { host, worker } = await mount({ storage: { runtimes: { '2718': r } }, commands })
      await assert.rejects(worker.request('envs.planRemove', { envId: 'data' }), code('runtime_check_failed'))
      assert.deepEqual(stored(host), [DATA])
      await worker.deactivate()
    }
  }
  const { worker } = await mount({ storage: { envs: [EXISTING], runtimes: { '2718': runtime('existing:ab') } } })
  await assert.rejects(worker.request('envs.forget', { envId: 'existing:ab' }), code('runtime_check_failed'))
  await worker.deactivate()
})

test('envs.forget drops an existing env, its project choices and snapshot, and never runs a command', async () => {
  const locked = { ...EXISTING, allowChanges: false }
  const { host, worker, deps } = await mount({
    storage: {
      envs: [DATA, locked],
      projectEnvs: { p1: 'existing:ab', p2: 'data' },
      'snapshot:existing:ab': { at: 6, freeze: 'x==1\n' }
    },
    files: { '/p/.venv/bin/marimo': '', '/p/.venv/pyvenv.cfg': '' }
  })
  assert.deepEqual(await worker.request('envs.forget', { envId: 'existing:ab' }), { ok: true })
  const storage = host.data().storage
  assert.deepEqual(storage.envs, [DATA])
  assert.deepEqual(storage.projectEnvs, { p2: 'data' })
  assert.equal(storage['snapshot:existing:ab'], undefined)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran, [])
  assert.equal(await deps.fs.exists('/p/.venv/bin/marimo'), true, 'the folder stays')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('envs.forget refuses a plugin env that can be removed (use Remove) and an unknown env', async () => {
  const { host, worker } = await mount()
  await assert.rejects(worker.request('envs.forget', { envId: 'data' }), code('not_owned'))
  await assert.rejects(worker.request('envs.forget', { envId: 'data' }), /Remove it instead/)
  await assert.rejects(worker.request('envs.forget', { envId: 'nope' }), code('env_missing'))
  assert.deepEqual(stored(host), [DATA])
  await worker.deactivate()
})

test('removing the default env lists it again as the virtual, not-yet-created default', async () => {
  const before = await mount({ storage: { envs: [] } })
  const virtual = await before.worker.request('envs.list', {})
  await before.worker.deactivate()

  const def = plugin('default')
  const { host, worker, deps } = await mount({
    storage: { envs: [def], projectEnvs: { p1: 'default' } },
    files: { [`${ROOT}/default/pyvenv.cfg`]: '' }
  })
  const created = (await worker.request('envs.list', {})) as { envs: { id: string; stored: boolean }[] }
  assert.equal(created.envs[0]!.stored, true)
  const plan = (await worker.request('envs.planRemove', { envId: 'default' })) as CommandPlan
  await worker.request('plan.run', { id: plan.id })
  await finishRun(deps, plan.id, ['done'], `${ROOT}/default`)
  const after = (await worker.request('envs.list', {})) as { envs: { id: string; stored: boolean }[] }
  assert.deepEqual(host.data().storage.envs, [])
  assert.deepEqual(host.data().storage.projectEnvs, {})
  assert.deepEqual(after, virtual)
  assert.equal(after.envs[0]!.stored, false)
  await worker.deactivate()
})

// --- stranded plugin envs: Forget is allowed, record only ---

const STRANDED: Record<string, { env: EnvRecord; files?: Record<string, string>; links?: Record<string, string>; settings?: Record<string, string> }> = {
  'folder missing': { env: plugin('gone') },
  'envRoot changed': { env: DATA, settings: { envRoot: '/elsewhere/envs' }, files: { '/elsewhere/envs/x/pyvenv.cfg': '' } },
  'outside envRoot': { env: plugin('away', '/other/away'), files: { '/other/away/pyvenv.cfg': '' } },
  'resolves outside': { env: plugin('link'), links: { [`${ROOT}/link`]: '/outside/venv' }, files: { '/outside/venv/pyvenv.cfg': '' } },
  'own folder is a symlink': { env: plugin('inside'), links: { [`${ROOT}/inside`]: `${ROOT}/real` }, files: { [`${ROOT}/real/pyvenv.cfg`]: '' } },
  'no venv markers': { env: plugin('bare'), files: { [`${ROOT}/bare/lib/x.py`]: '' } }
}

test('envs.forget drops a stranded plugin env (record only): folder missing, outside envRoot, a symlink, or no venv', async () => {
  for (const [name, c] of Object.entries(STRANDED)) {
    const { host, worker, deps } = await mount({
      storage: { envs: [c.env, EXISTING], projectEnvs: { p1: c.env.id, p2: 'existing:ab' }, [`snapshot:${c.env.id}`]: { at: 5, freeze: 'x==1\n' } },
      settings: c.settings,
      files: c.files,
      links: c.links
    })
    assert.deepEqual(await worker.request('envs.forget', { envId: c.env.id }), { ok: true }, name)
    const storage = host.data().storage
    assert.deepEqual(storage.envs, [EXISTING], name)
    assert.deepEqual(storage.projectEnvs, { p2: 'existing:ab' }, name)
    assert.equal(storage[`snapshot:${c.env.id}`], undefined, name)
    assert.deepEqual(host.callsOf('terminal.create'), [], name)
    for (const f of Object.keys(c.files ?? {})) assert.equal(await deps.fs.exists(f), true, `${name}: ${f} stays`)
    await worker.deactivate()
  }
})

test('envs.forget still refuses a live plugin env (it passes the Remove checks): Remove it instead', async () => {
  const { host, worker } = await mount({ files: { [`${ROOT}/data/bin/python`]: '' } })
  await assert.rejects(worker.request('envs.forget', { envId: 'data' }), (e: unknown) => {
    return code('not_owned')(e) && /Remove it instead/.test((e as Error).message)
  })
  assert.deepEqual(stored(host), [DATA])
  await worker.deactivate()
})

test('envs.forget of a stranded plugin env is refused while a server started with it runs', async () => {
  const stranded = plugin('data', '/other/data')
  const { host, worker } = await mount({
    storage: { envs: [stranded], runtimes: { '2718': runtime('data') } },
    commands: { ...LIVE, [PS_CMD]: ok(`  4242 /other/data/bin/marimo edit --port 2718 --token-password-file ${TOKEN} /w/a.py\n`) }
  })
  await assert.rejects(worker.request('envs.forget', { envId: 'data' }), code('env_in_use'))
  assert.deepEqual(stored(host), [stranded])
  await worker.deactivate()
})

test('envs.list: removable is true only for a plugin env that passes the Remove location and venv checks', async () => {
  const { worker } = await mount({
    storage: {
      envs: [DATA, plugin('gone'), plugin('inside'), plugin('away', '/other/away'), plugin('bare'), EXISTING]
    },
    files: {
      [`${ROOT}/real/pyvenv.cfg`]: '',
      '/other/away/pyvenv.cfg': '',
      [`${ROOT}/bare/lib/x.py`]: '',
      '/p/.venv/pyvenv.cfg': ''
    },
    links: { [`${ROOT}/inside`]: `${ROOT}/real` }
  })
  const out = (await worker.request('envs.list', {})) as { envs: { id: string; stored: boolean; removable: boolean }[] }
  assert.deepEqual(
    out.envs.map((e) => [e.id, e.stored, e.removable]),
    [
      ['default', false, false],
      ['data', true, true],
      ['gone', true, false],
      ['inside', true, false],
      ['away', true, false],
      ['bare', true, false],
      ['existing:ab', true, false]
    ]
  )
  await worker.deactivate()
})

test('envs.list: removable follows the envRoot setting', async () => {
  const { worker } = await mount({ settings: { envRoot: '/elsewhere/envs' } })
  const out = (await worker.request('envs.list', {})) as { envs: { id: string; removable: boolean }[] }
  assert.deepEqual(out.envs.find((e) => e.id === 'data')?.removable, false)
  await worker.deactivate()
})

// --- undo files ---

const SNAPS = '/home/u/.orca-marimo/snapshots'

test('forgetting an env deletes its undo files and only its own', async () => {
  const keep = [
    `${SNAPS}/data-2-7.txt`, // env "data-2"
    `${SNAPS}/data2-5.txt`,
    `${SNAPS}/mydata-5.txt`,
    `${SNAPS}/data-5.bak`,
    `${SNAPS}/existing:ab-6.txt`,
    `${SNAPS}/data-x.txt`
  ]
  const own = [`${SNAPS}/data-5.txt`, `${SNAPS}/data-1700000000000.txt`]
  const { host, worker, deps } = await mount({
    files: Object.fromEntries([...keep, ...own, `${SNAPS}/sub/data-5.txt`].map((f) => [f, 'x==1\n']))
  })
  const plan = (await worker.request('envs.planRemove', { envId: 'data' })) as CommandPlan
  await worker.request('plan.run', { id: plan.id })
  await finishRun(deps, plan.id, ['done'], `${ROOT}/data`)
  await worker.request('plan.wait', {})
  for (const f of own) assert.equal(await deps.fs.exists(f), false, `${f} goes`)
  for (const f of [...keep, `${SNAPS}/sub/data-5.txt`]) assert.equal(await deps.fs.exists(f), true, `${f} stays`)
  assert.deepEqual(host.data().storage.envs, [])
  await worker.deactivate()
})

test('forget of an existing env (id with a colon) deletes only its undo files; a missing snapshot folder is fine', async () => {
  const { worker, deps } = await mount({
    storage: { envs: [DATA, EXISTING] },
    files: { [`${SNAPS}/existing:ab-6.txt`]: 'x', [`${SNAPS}/data-5.txt`]: 'y' }
  })
  await worker.request('envs.forget', { envId: 'existing:ab' })
  assert.equal(await deps.fs.exists(`${SNAPS}/existing:ab-6.txt`), false)
  assert.equal(await deps.fs.exists(`${SNAPS}/data-5.txt`), true)
  await worker.deactivate()

  const none = await mount({ storage: { envs: [EXISTING] } })
  assert.deepEqual(await none.worker.request('envs.forget', { envId: 'existing:ab' }), { ok: true })
  assert.deepEqual(none.host.data().storage.envs, [])
  await none.worker.deactivate()
})

test('re-creating an env a running marimo uses is env_in_use, when planned and again when run', async () => {
  const running = { envs: [DATA], runtimes: { '2718': runtime('data') } }
  const planned = await mount({ storage: running, commands: LIVE })
  await assert.rejects(planned.worker.request('envs.planCreate', { name: 'data' }), code('env_in_use'))
  assert.equal(Object.keys(planned.host.data().storage).some((k) => k.startsWith('plans:')), false)
  await planned.worker.deactivate()

  // The server starts between the plan and Confirm.
  const commands: Record<string, RunResult> = {}
  const later = await mount({ commands })
  const plan = (await later.worker.request('envs.planCreate', { name: 'data' })) as CommandPlan
  assert.ok(plan.commands[0]!.includes("'--clear'"))
  Object.assign(commands, LIVE)
  await later.deps.orca.storage.set('runtimes', { '2718': runtime('data') } as never)
  await assert.rejects(later.worker.request('plan.run', { id: plan.id }), code('env_in_use'))
  assert.deepEqual(later.host.callsOf('terminal.create'), [])
  assert.ok(later.host.data().storage[`plans:${plan.id}`])
  await later.worker.deactivate()
})

test('re-creating an env is runtime_check_failed when ps or lsof cannot run', async () => {
  const broken = { [PS_CMD]: { code: 1, stdout: '', stderr: 'no ps' } }
  const { worker } = await mount({ storage: { envs: [DATA], runtimes: { '2718': runtime('data') } }, commands: broken })
  await assert.rejects(worker.request('envs.planCreate', { name: 'data' }), code('runtime_check_failed'))
  await worker.deactivate()
})
