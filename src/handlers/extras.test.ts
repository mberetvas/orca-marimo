import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import type { CommandPlan, EnvRecord } from '../protocol'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'
import type { RunResult } from '../worker/runner'

const EXISTING: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
const ok = (stdout: string, stderr = ''): RunResult => ({ code: 0, stdout, stderr })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c

const ENV = '/home/u/.orca-marimo/envs/default'
const QUIET = '/home/u/.orca-marimo/empty'
const uv = (...argv: string[]) => joinCommand(['uv', 'pip', ...argv])
const scriptKey = (dist: string, env = ENV) => joinCommand([`${env}/bin/python`, '-I', '/plugin/python/extras.py', dist])
const PIP_CHECK = uv('check', '--no-config', '-p', ENV)
const extra = (name: string, installed: number, total: number) => ({ name, requires: ['a', 'b'].slice(0, total), installed, total })
const output = (...extras: ReturnType<typeof extra>[]) => ok(JSON.stringify({ dist: 'marimo', version: '0.25.2', extras }))

async function mount(
  opts: { storage?: Record<string, unknown>; commands?: Record<string, RunResult>; files?: Record<string, string> } = {}
) {
  const host = mockHost({ storage: opts.storage as never })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({ orca, files: { [`${ENV}/bin/python`]: '', ...opts.files }, commands: opts.commands })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const plans = (host: ReturnType<typeof mockHost>) =>
  Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length

// --- extras.list ---

test('extras.list adds the state to each extra: all installed is full, some partial, none empty', async () => {
  const { worker } = await mount({
    commands: {
      [scriptKey('marimo')]: ok(
        JSON.stringify({
          dist: 'marimo',
          version: '0.25.2',
          extras: [
            { name: 'sql', requires: ['duckdb', 'polars', 'sqlglot'], installed: 3, total: 3 },
            { name: 'otel', requires: ['a', 'b', 'c', 'd'], installed: 1, total: 4 },
            { name: 'lsp', requires: ['a', 'b'], installed: 0, total: 2 },
            { name: 'none', requires: [], installed: 0, total: 0 }
          ]
        })
      )
    }
  })
  const out = (await worker.request('extras.list', { envId: 'default', dist: 'marimo' })) as {
    dist: string
    version: string
    extras: { name: string; state: string; installed: number; total: number; requires: string[] }[]
  }
  assert.equal(out.dist, 'marimo')
  assert.equal(out.version, '0.25.2')
  assert.deepEqual(
    out.extras.map((e) => [e.name, e.state, e.installed, e.total]),
    [
      ['sql', 'full', 3, 3],
      ['otel', 'partial', 1, 4],
      ['lsp', 'empty', 0, 2],
      ['none', 'full', 0, 0]
    ]
  )
  assert.deepEqual(out.extras[0].requires, ['duckdb', 'polars', 'sqlglot'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('extras.list runs extras.py with the env Python, -I and the quiet cwd', async () => {
  const { worker, deps } = await mount({ commands: { [scriptKey('marimo')]: output(extra('a', 1, 1)) } })
  await worker.request('extras.list', { envId: 'default', dist: 'marimo' })
  assert.deepEqual(deps.ran, [scriptKey('marimo')])
  assert.equal(deps.cwds.get(scriptKey('marimo')), QUIET)
  await worker.deactivate()
})

test('extras.list passes an uninstalled package on as error not_installed', async () => {
  const { worker } = await mount({ commands: { [scriptKey('nope')]: ok('{"dist":"nope","error":"not_installed"}') } })
  const out = await worker.request('extras.list', { envId: 'default', dist: 'nope' })
  assert.deepEqual(out, { dist: 'nope', error: 'not_installed' })
  await worker.deactivate()
})

test('extras.list works on a locked env (it only reads); an env without Python or an unknown env is env_missing', async () => {
  const { worker, deps } = await mount({
    storage: { envs: [EXISTING] },
    files: { '/p/.venv/bin/python': '' },
    commands: { [scriptKey('marimo', '/p/.venv')]: output(extra('a', 0, 1)) }
  })
  const out = (await worker.request('extras.list', { envId: 'existing:ab', dist: 'marimo' })) as { extras: { state: string }[] }
  assert.equal(out.extras[0].state, 'empty')
  assert.equal(deps.ran.length, 1)
  await assert.rejects(worker.request('extras.list', { envId: 'nope', dist: 'marimo' }), code('env_missing'))
  await worker.deactivate()
  const bare = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(bare.worker.request('extras.list', { envId: 'existing:ab', dist: 'marimo' }), code('env_missing'))
  await bare.worker.deactivate()
})

test('extras.list refuses a name that is not a bare PyPI name, without running anything', async () => {
  const { worker, deps } = await mount()
  for (const dist of ['', 'marimo[sql]', 'marimo>=1', '-e', 'a b', 'x.tar', 'x.tar.gz', 'https://x/y.whl', '/abs', './p', 'a;b', 'pkg @ https://x']) {
    await assert.rejects(worker.request('extras.list', { envId: 'default', dist }), code('invalid_name'))
  }
  assert.deepEqual(deps.ran, [])
  await worker.deactivate()
})

test('extras.list reports a script that fails with its last stderr line, and one that prints something else', async () => {
  const { worker } = await mount({
    commands: {
      [scriptKey('a')]: { code: 1, stdout: '', stderr: 'Traceback\nValueError: boom\n' },
      [scriptKey('b')]: ok('not json'),
      [scriptKey('c')]: ok('{"dist":"c","version":"1","extras":[{"name":"x"}]}'),
      [scriptKey('d')]: ok('{"dist":"d"}')
    }
  })
  await assert.rejects(worker.request('extras.list', { envId: 'default', dist: 'a' }), (e: unknown) => code('pip_failed')(e) && (e as Error).message.includes('ValueError: boom'))
  for (const dist of ['b', 'c', 'd']) {
    await assert.rejects(worker.request('extras.list', { envId: 'default', dist }), code('pip_failed'))
  }
  await worker.deactivate()
})

// --- extras.planAdd ---

test('extras.planAdd plans uv pip install name[extra], then uv pip check; stored, not run', async () => {
  const { host, worker, deps } = await mount()
  const plan = (await worker.request('extras.planAdd', { envId: 'default', dist: 'marimo', extra: 'lsp' })) as CommandPlan
  assert.deepEqual(plan.commands, [
    "'uv' 'pip' 'install' '--no-config' '-p' '/home/u/.orca-marimo/envs/default' 'marimo[lsp]'",
    "'uv' 'pip' 'check' '--no-config' '-p' '/home/u/.orca-marimo/envs/default'"
  ])
  assert.equal(plan.commands[1], PIP_CHECK)
  assert.deepEqual(plan.warnings, ['Counts are approximate (environment markers are ignored).'])
  assert.equal(plan.envId, 'default')
  assert.equal(plan.kind, 'install')
  assert.ok(plan.title.includes('marimo[lsp]'))
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  assert.deepEqual(deps.ran, [])
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('extras.planAdd accepts extra names with dots, dashes and underscores', async () => {
  const { worker } = await mount()
  for (const name of ['a', 'my-extra', 'my_extra', 'my.extra', '3d', 'A1']) {
    await worker.request('extras.planAdd', { envId: 'default', dist: 'marimo', extra: name })
  }
  await worker.deactivate()
})

test('extras.planAdd refuses a package or extra that is not a plain name', async () => {
  const { host, worker } = await mount()
  for (const dist of ['', 'marimo[sql]', 'marimo>=1', '-e', 'a b', 'x.tar', 'https://x/y.whl', 'a;b']) {
    await assert.rejects(worker.request('extras.planAdd', { envId: 'default', dist, extra: 'sql' }), code('invalid_name'))
  }
  for (const name of ['', '-x', '.x', 'a,b', 'a]', 'a b', 'a[b', "a'b", 'a;b', 'a\nb', '--flag']) {
    await assert.rejects(worker.request('extras.planAdd', { envId: 'default', dist: 'marimo', extra: name }), code('invalid_name'))
  }
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('extras.planAdd on a locked env rejects env_locked; an unknown env is env_missing', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(worker.request('extras.planAdd', { envId: 'existing:ab', dist: 'marimo', extra: 'lsp' }), code('env_locked'))
  await assert.rejects(worker.request('extras.planAdd', { envId: 'nope', dist: 'marimo', extra: 'lsp' }), code('env_missing'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})
