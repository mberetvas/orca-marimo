import type { OrcaWorkerApi } from 'orca/worker'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { NB } from '../core/test-fixtures'
import type { CommandPlan, EnvRecord } from '../protocol'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const DEFAULT_PY = '/home/u/.orca-marimo/envs/default/bin/python'
const SCRIPT = '/plugin/python/scan_imports.py'
const scanKey = (python: string, notebook: string) => joinCommand([python, '-I', SCRIPT, notebook])
const EXISTING: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
const INLINE = `# /// script\n# dependencies = ["numpy"]\n# ///\n${NB}`
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })
const scanOut = (missing: unknown[]) => ok(JSON.stringify({ python: '3.12.1', missing }))
const dlt = {
  module: 'dlt',
  top: 'dlt',
  locations: [{ file: '/w/a.py', line: 1 }],
  optional: false
}
const ws = { id: 'w1', kind: 'worktree', name: 'w', project: 'proj', projectId: 'p1', path: '/w', branch: 'main', hostId: 'local' }
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || String(e).includes(c)

async function mount(
  opts: {
    storage?: Record<string, unknown>
    files?: Record<string, string>
    commands?: Record<string, RunResult>
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws], truncated: false },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] },
      'terminal.create': { terminalId: 't1' }
    },
    storage: opts.storage as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({ orca, files: { '/w/a.py': NB, ...opts.files }, commands: opts.commands })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

test('packages.missing scans with the default env python and adds a guess and a PyPI link', async () => {
  const cv2 = { module: 'cv2', top: 'cv2', locations: [{ file: '/w/a.py', line: 3 }], optional: true }
  const { worker, deps } = await mount({ commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([dlt, cv2]) } })
  const out = await worker.request('packages.missing', { notebook: '/w/a.py' })
  assert.deepEqual(out, {
    envId: 'default',
    mode: 'env',
    missing: [
      { module: 'dlt', guess: 'dlt', pypi: 'https://pypi.org/project/dlt/', optional: false, locations: dlt.locations },
      { module: 'cv2', guess: 'opencv-python', pypi: 'https://pypi.org/project/opencv-python/', optional: true, locations: cv2.locations }
    ]
  })
  assert.deepEqual(deps.ran, [scanKey(DEFAULT_PY, '/w/a.py')])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('packages.missing guesses google-cloud-* for a namespace import and leaves a bare namespace unguessed', async () => {
  const row = (module: string, line: number) => ({ module, top: module.split('.')[0], locations: [{ file: '/w/a.py', line }], optional: false })
  const { worker } = await mount({
    commands: {
      [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([row('google.cloud.bigquery', 1), row('google.cloud', 2), row('azure.storage.blob', 3)])
    }
  })
  const out = (await worker.request('packages.missing', { notebook: '/w/a.py' })) as { missing: unknown[] }
  assert.deepEqual(out.missing, [
    {
      module: 'google.cloud.bigquery',
      guess: 'google-cloud-bigquery',
      pypi: 'https://pypi.org/project/google-cloud-bigquery/',
      optional: false,
      locations: [{ file: '/w/a.py', line: 1 }]
    },
    {
      module: 'google.cloud',
      guess: '',
      pypi: 'https://pypi.org/search/?q=google.cloud',
      hint: 'Namespace package: install the specific google-cloud-… package',
      optional: false,
      locations: [{ file: '/w/a.py', line: 2 }]
    },
    {
      module: 'azure.storage.blob',
      guess: 'azure-storage-blob',
      pypi: 'https://pypi.org/project/azure-storage-blob/',
      optional: false,
      locations: [{ file: '/w/a.py', line: 3 }]
    }
  ])
  await worker.deactivate()
})

test("packages.missing uses the notebook's project env", async () => {
  const { worker } = await mount({
    storage: { envs: [EXISTING], projectEnvs: { p1: 'existing:ab' } },
    commands: { [scanKey('/p/.venv/bin/python', '/w/a.py')]: scanOut([]) }
  })
  const out = await worker.request('packages.missing', { notebook: '/w/a.py' })
  assert.deepEqual(out, { envId: 'existing:ab', mode: 'env', missing: [] })
  await worker.deactivate()
})

test('packages.missing for an inline-deps notebook scans with the default env python in sandbox mode', async () => {
  const { worker } = await mount({
    storage: { envs: [EXISTING], projectEnvs: { p1: 'existing:ab' } },
    files: { '/w/a.py': INLINE },
    commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([dlt]) }
  })
  const out = (await worker.request('packages.missing', { notebook: '/w/a.py' })) as { envId: string; mode: string }
  assert.equal(out.envId, 'default')
  assert.equal(out.mode, 'sandbox')
  await worker.deactivate()
})

test('packages.missing for an inline-deps notebook drops rows its script block already declares', async () => {
  const declared = `# /// script\n# dependencies = [\n#     "dlt[postgres]>=1.0",\n#     "Opencv_Python",\n# ]\n# ///\n${NB}`
  const cv2 = { module: 'cv2', top: 'cv2', locations: [{ file: '/w/a.py', line: 3 }], optional: false }
  const foo = { module: 'foo', top: 'foo', locations: [{ file: '/w/a.py', line: 4 }], optional: false }
  const { worker } = await mount({
    files: { '/w/a.py': declared },
    commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([dlt, cv2, foo]) }
  })
  const out = (await worker.request('packages.missing', { notebook: '/w/a.py' })) as {
    mode: string
    missing: { module: string }[]
  }
  assert.equal(out.mode, 'sandbox')
  assert.deepEqual(
    out.missing.map((m) => m.module),
    ['foo']
  )
  await worker.deactivate()
})

test('packages.missing keeps every row for a notebook without inline deps, whatever its text says', async () => {
  const text = `${NB}\n# dependencies = ["dlt"]\n`
  const { worker } = await mount({
    files: { '/w/a.py': text },
    commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([dlt]) }
  })
  const out = (await worker.request('packages.missing', { notebook: '/w/a.py' })) as { missing: unknown[] }
  assert.equal(out.missing.length, 1)
  await worker.deactivate()
})

test('packages.missing works for a notebook outside every workspace with no focused workspace', async () => {
  const host = mockHost({
    results: { 'workspace.list': { workspaces: [], truncated: false }, 'workspace.readContext': null }
  })
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWith(
          orca,
          fakeDeps({ orca, files: { '/lib/x.py': NB }, commands: { [scanKey(DEFAULT_PY, '/lib/x.py')]: scanOut([]) } })
        )
    } as any,
    { host }
  )
  const out = await worker.request('packages.missing', { notebook: '/lib/x.py' })
  assert.deepEqual(out, { envId: 'default', mode: 'env', missing: [] })
  await worker.deactivate()
})

test('packages.missing throws the last line of stderr when the scan fails', async () => {
  const { worker } = await mount({
    commands: {
      [scanKey(DEFAULT_PY, '/w/a.py')]: { code: 1, stdout: '', stderr: 'Traceback...\n/w/a.py:2: SyntaxError: bad\n' }
    }
  })
  await assert.rejects(worker.request('packages.missing', { notebook: '/w/a.py' }), code('scan_failed'))
  await assert.rejects(worker.request('packages.missing', { notebook: '/w/a.py' }), (e) =>
    String(e).includes('/w/a.py:2: SyntaxError: bad') && !String(e).includes('Traceback')
  )
  await worker.deactivate()
})

test('packages.missing reports a missing env python as env_missing, and bad output as scan_failed', async () => {
  const none = await mount()
  await assert.rejects(none.worker.request('packages.missing', { notebook: '/w/a.py' }), code('env_missing'))
  await none.worker.deactivate()
  const junk = await mount({ commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: ok('not json') } })
  await assert.rejects(junk.worker.request('packages.missing', { notebook: '/w/a.py' }), code('scan_failed'))
  await junk.worker.deactivate()
})

test('packages.missing refuses a relative or flag-like notebook path', async () => {
  const { worker } = await mount()
  for (const notebook of ['a.py', '-x.py', '']) {
    await assert.rejects(worker.request('packages.missing', { notebook }), code('invalid_path'))
  }
  await worker.deactivate()
})

test('packages.planInstall on a locked env rejects env_locked and saves nothing', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(
    worker.request('packages.planInstall', { envId: 'existing:ab', packages: ['dlt'] }),
    code('env_locked')
  )
  assert.equal(Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length, 0)
  await worker.deactivate()
})

test('packages.planInstall on the default env plans one uv pip install, stored but not run', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('packages.planInstall', { envId: 'default', packages: ['dlt'] })) as CommandPlan
  assert.deepEqual(plan.commands, ["'uv' 'pip' 'install' '--no-config' '-p' '/home/u/.orca-marimo/envs/default' 'dlt'"])
  assert.equal(plan.kind, 'install')
  assert.equal(plan.envId, 'default')
  assert.deepEqual(host.data().storage['plans:tok'], plan)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('packages.planInstall on an unlocked existing env works; an unknown env is env_missing', async () => {
  const { worker } = await mount({ storage: { envs: [{ ...EXISTING, allowChanges: true }] } })
  const plan = (await worker.request('packages.planInstall', {
    envId: 'existing:ab',
    packages: ['dlt', 'polars>=1']
  })) as CommandPlan
  assert.deepEqual(plan.commands, ["'uv' 'pip' 'install' '--no-config' '-p' '/p/.venv' 'dlt' 'polars>=1'"])
  await assert.rejects(worker.request('packages.planInstall', { envId: 'nope', packages: ['dlt'] }), code('env_missing'))
  await worker.deactivate()
})

test('packages.planInstall trims names and rejects empty, flag-like and spaced ones with invalid_name', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('packages.planInstall', { envId: 'default', packages: ['  dlt '] })) as CommandPlan
  assert.deepEqual(plan.commands, ["'uv' 'pip' 'install' '--no-config' '-p' '/home/u/.orca-marimo/envs/default' 'dlt'"])
  for (const packages of [[], [''], ['   '], ['-r evil'], ['--index-url=x'], ['a b'], ['a\tb'], ['a\nb'], ['dlt', '-e']]) {
    await assert.rejects(worker.request('packages.planInstall', { envId: 'default', packages }), code('invalid_name'))
  }
  assert.equal(Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length, 1, 'only the valid plan is stored')
  await worker.deactivate()
})

test('packages.planInlineDep plans uv add --script and warns that it edits the notebook', async () => {
  const { host, worker } = await mount({ files: { '/w/a.py': INLINE } })
  const plan = (await worker.request('packages.planInlineDep', { notebook: '/w/a.py', packages: ['dlt'] })) as CommandPlan
  assert.deepEqual(plan.commands, ["'uv' 'add' '--no-config' '--script' '/w/a.py' 'dlt'"])
  assert.ok(plan.warnings.includes('This edits the notebook file.'))
  assert.equal(plan.kind, 'inline-dep')
  assert.equal(plan.envId, undefined, 'no env is touched, so no env lock applies')
  assert.deepEqual(host.data().storage['plans:tok'], plan)
  await worker.deactivate()
})

test('packages.planInlineDep validates the path and the names', async () => {
  const { worker } = await mount()
  for (const notebook of ['a.py', '-x.py']) {
    await assert.rejects(worker.request('packages.planInlineDep', { notebook, packages: ['dlt'] }), code('invalid_path'))
  }
  await assert.rejects(worker.request('packages.planInlineDep', { notebook: '/w/a.py', packages: ['-x'] }), code('invalid_name'))
  await assert.rejects(worker.request('packages.planInlineDep', { notebook: '/w/a.py', packages: [] }), code('invalid_name'))
  await worker.deactivate()
})

// --- installed packages, preview, requirements file, uninstall, health ---

const fixture = (name: string) => nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))
const DEFAULT_ENV = '/home/u/.orca-marimo/envs/default'
const HAS_PYTHON = { [`${DEFAULT_ENV}/bin/python`]: '' }
const uv = (...argv: string[]) => joinCommand(['uv', 'pip', ...argv])
const LIST_KEY = uv('list', '--no-config', '-p', DEFAULT_ENV, '--format', 'json')
const previewKey = (spec: string, env = DEFAULT_ENV) => uv('install', '--no-config', '-p', env, '--dry-run', '--no-build', spec)
const CHECK_KEY = uv('check', '--no-config', '-p', DEFAULT_ENV)
const plans = (host: ReturnType<typeof mockHost>) =>
  Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length

test('packages.installed lists name and version from uv pip list, with --no-config', async () => {
  const { worker, deps } = await mount({
    files: HAS_PYTHON,
    commands: { [LIST_KEY]: ok(await fixture('pip-list.json')) }
  })
  const out = (await worker.request('packages.installed', { envId: 'default' })) as {
    packages: { name: string; version: string }[]
  }
  assert.deepEqual(out.packages.find((p) => p.name === 'marimo'), { name: 'marimo', version: '0.26.0' })
  assert.deepEqual(deps.ran, [LIST_KEY])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('packages.installed works on a locked env (read-only)', async () => {
  const { worker } = await mount({
    storage: { envs: [EXISTING] },
    files: { '/p/.venv/bin/python': '' },
    commands: { [uv('list', '--no-config', '-p', '/p/.venv', '--format', 'json')]: ok('[{"name":"a","version":"1"}]') }
  })
  assert.deepEqual(await worker.request('packages.installed', { envId: 'existing:ab' }), {
    packages: [{ name: 'a', version: '1' }]
  })
  await worker.deactivate()
})

test('packages.installed: an unknown env or one with no python is env_missing; uv failing is pip_failed', async () => {
  const none = await mount()
  await assert.rejects(none.worker.request('packages.installed', { envId: 'nope' }), code('env_missing'))
  await assert.rejects(none.worker.request('packages.installed', { envId: 'default' }), code('env_missing'))
  assert.deepEqual(none.deps.ran, [], 'uv is not run for an env that does not exist')
  await none.worker.deactivate()
  const bad = await mount({
    files: HAS_PYTHON,
    commands: { [LIST_KEY]: { code: 2, stdout: '', stderr: 'Using Python 3.12\nerror: boom\n' } }
  })
  await assert.rejects(bad.worker.request('packages.installed', { envId: 'default' }), code('pip_failed'))
  await assert.rejects(bad.worker.request('packages.installed', { envId: 'default' }), (e) => String(e).includes('error: boom'))
  await bad.worker.deactivate()
  const junk = await mount({ files: HAS_PYTHON, commands: { [LIST_KEY]: ok('nope') } })
  await assert.rejects(junk.worker.request('packages.installed', { envId: 'default' }), code('pip_failed'))
  await junk.worker.deactivate()
})

test('packages.preview parses the dry run from stderr, runs it with --no-config, and stores no plan', async () => {
  const { host, worker, deps } = await mount({
    files: HAS_PYTHON,
    commands: {
      [previewKey('tabulate')]: { code: 0, stdout: '', stderr: await fixture('dry-run-changes.txt') },
      [previewKey('polars')]: { code: 0, stdout: '', stderr: await fixture('dry-run.txt') }
    }
  })
  assert.deepEqual(await worker.request('packages.preview', { envId: 'default', spec: 'tabulate' }), {
    changes: [{ name: 'tabulate', from: null, to: '0.10.0' }]
  })
  assert.deepEqual(await worker.request('packages.preview', { envId: 'default', spec: ' polars ' }), { changes: [] })
  assert.deepEqual(deps.ran, [previewKey('tabulate'), previewKey('polars')])
  assert.equal(plans(host), 0)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('packages.preview is allowed on a locked env, and takes extras and specifiers', async () => {
  const key = previewKey('dlt[postgres]>=1.0', '/p/.venv')
  const { worker } = await mount({
    storage: { envs: [EXISTING] },
    files: { '/p/.venv/bin/python': '' },
    commands: { [key]: { code: 0, stdout: '', stderr: ' - marimo==0.25.2\n + marimo==0.26.0\n' } }
  })
  assert.deepEqual(await worker.request('packages.preview', { envId: 'existing:ab', spec: 'dlt[postgres]>=1.0' }), {
    changes: [{ name: 'marimo', from: '0.25.2', to: '0.26.0' }]
  })
  await worker.deactivate()
})

test('packages.preview validates the spec and reports a failed resolve as pip_failed', async () => {
  const { worker, deps } = await mount({
    files: HAS_PYTHON,
    commands: {
      [previewKey('zzz')]: {
        code: 1,
        stdout: '',
        stderr: 'Using Python 3.12\n  x No solution found when resolving dependencies:\n  `-> zzz was not found in the package registry\n'
      }
    }
  })
  for (const spec of ['', '  ', '-r evil', '--index-url=x', 'a b', 'a\nb']) {
    await assert.rejects(worker.request('packages.preview', { envId: 'default', spec }), code('invalid_name'))
  }
  assert.deepEqual(deps.ran, [])
  await assert.rejects(worker.request('packages.preview', { envId: 'default', spec: 'zzz' }), code('pip_failed'))
  await assert.rejects(worker.request('packages.preview', { envId: 'default', spec: 'zzz' }), (e) =>
    String(e).includes('No solution found') && !String(e).includes('Using Python')
  )
  await assert.rejects(worker.request('packages.preview', { envId: 'nope', spec: 'zzz' }), code('env_missing'))
  await worker.deactivate()
})

test('packages.planFromFile plans uv pip install -r with the quoted absolute path, stored but not run', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('packages.planFromFile', {
    envId: 'default',
    file: "/w/my reqs/it's.txt"
  })) as CommandPlan
  assert.deepEqual(plan.commands, [uv('install', '--no-config', '-p', DEFAULT_ENV, '-r', "/w/my reqs/it's.txt")])
  assert.equal(plan.commands[0], "'uv' 'pip' 'install' '--no-config' '-p' '/home/u/.orca-marimo/envs/default' '-r' '/w/my reqs/it'\\''s.txt'")
  assert.equal(plan.kind, 'install')
  assert.equal(plan.envId, 'default')
  assert.ok(plan.title.includes("it's.txt"))
  assert.ok(!plan.warnings.some((w) => w.includes('from PyPI')), 'the file decides where packages come from')
  assert.ok(plan.warnings.some((w) => w.includes('URLs') && w.includes('run')), plan.warnings.join('|'))
  assert.deepEqual(host.data().storage['plans:tok'], plan)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('packages.planFromFile refuses a relative or flag-like path, a locked env and an unknown env', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  for (const file of ['reqs.txt', '-r.txt', '../reqs.txt', '~/reqs.txt', '']) {
    await assert.rejects(worker.request('packages.planFromFile', { envId: 'default', file }), code('invalid_path'))
  }
  await assert.rejects(worker.request('packages.planFromFile', { envId: 'existing:ab', file: '/w/r.txt' }), code('env_locked'))
  await assert.rejects(worker.request('packages.planFromFile', { envId: 'nope', file: '/w/r.txt' }), code('env_missing'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('packages.planUninstall plans uv pip uninstall --no-config, stored but not run', async () => {
  const { host, worker } = await mount()
  const plan = (await worker.request('packages.planUninstall', { envId: 'default', name: 'pandas' })) as CommandPlan
  assert.deepEqual(plan.commands, [uv('uninstall', '--no-config', '-p', DEFAULT_ENV, 'pandas')])
  assert.equal(plan.kind, 'uninstall')
  assert.equal(plan.envId, 'default')
  assert.ok(plan.title.includes('pandas'))
  assert.deepEqual(host.data().storage['plans:tok'], plan)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('packages.planUninstall warns before removing marimo itself', async () => {
  const { worker } = await mount()
  const marimo = (await worker.request('packages.planUninstall', { envId: 'default', name: 'marimo' })) as CommandPlan
  const other = (await worker.request('packages.planUninstall', { envId: 'default', name: 'pandas' })) as CommandPlan
  assert.ok(marimo.warnings.some((w) => w.includes('marimo')))
  assert.ok(!other.warnings.some((w) => w.includes('cannot open')))
  await worker.deactivate()
})

test('packages.planUninstall on a locked env rejects env_locked and saves nothing', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(worker.request('packages.planUninstall', { envId: 'existing:ab', name: 'pandas' }), code('env_locked'))
  await assert.rejects(worker.request('packages.planUninstall', { envId: 'nope', name: 'pandas' }), code('env_missing'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('packages.planUninstall validates the name', async () => {
  const { host, worker } = await mount()
  for (const name of ['', '  ', '-y', '--all', 'a b', 'a\nb']) {
    await assert.rejects(worker.request('packages.planUninstall', { envId: 'default', name }), code('invalid_name'))
  }
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('packages.health is ok on exit 0', async () => {
  const { worker, deps } = await mount({
    files: HAS_PYTHON,
    commands: { [CHECK_KEY]: { code: 0, stdout: '', stderr: await fixture('pip-check.txt') } }
  })
  assert.deepEqual(await worker.request('packages.health', { envId: 'default' }), { ok: true, problems: [] })
  assert.deepEqual(deps.ran, [CHECK_KEY])
  await worker.deactivate()
})

test('packages.health lists the problems of an incompatible env, also on a locked one', async () => {
  const out = await mount({
    storage: { envs: [EXISTING] },
    files: { '/p/.venv/bin/python': '' },
    commands: {
      [uv('check', '--no-config', '-p', '/p/.venv')]: { code: 1, stdout: '', stderr: await fixture('pip-check-fail.txt') }
    }
  })
  const result = (await out.worker.request('packages.health', { envId: 'existing:ab' })) as { ok: boolean; problems: string[] }
  assert.equal(result.ok, false)
  assert.equal(result.problems.length, 4)
  assert.ok(result.problems[0].startsWith('The package `requests` requires'))
  await out.worker.deactivate()
})

test('packages.health: uv itself failing (exit 2) or missing is pip_failed, not a list of problems', async () => {
  const failed = await mount({ files: HAS_PYTHON, commands: { [CHECK_KEY]: { code: 2, stdout: '', stderr: 'error: cannot read env' } } })
  await assert.rejects(failed.worker.request('packages.health', { envId: 'default' }), code('pip_failed'))
  await failed.worker.deactivate()
  const missing = await mount({ files: HAS_PYTHON })
  await assert.rejects(missing.worker.request('packages.health', { envId: 'default' }), code('pip_failed'))
  await assert.rejects(missing.worker.request('packages.health', { envId: 'nope' }), code('env_missing'))
  await missing.worker.deactivate()
})

const PYPI_ONLY = 'Only package names from PyPI are supported here.'
const NOT_PYPI = [
  'https://example.com/pkg.tar.gz',
  'git+https://github.com/o/r.git',
  'pkg @ https://example.com/p.whl',
  'pkg@https://example.com/p.whl',
  './pkg',
  '/abs/pkg',
  '~/pkg',
  'file:///tmp/pkg'
]
const refusedAsNotPypi = (e: unknown) => code('invalid_name')(e) && String(e).includes(PYPI_ONLY)

test('packages.preview refuses URL, VCS and path specs before running anything, so no build code runs silently', async () => {
  const { worker, deps } = await mount({ files: HAS_PYTHON })
  for (const spec of NOT_PYPI) {
    await assert.rejects(worker.request('packages.preview', { envId: 'default', spec }), refusedAsNotPypi)
  }
  assert.deepEqual(deps.ran, [])
  await worker.deactivate()
})

test('packages.planInstall and packages.planInlineDep refuse URL, VCS and path specs and store no plan', async () => {
  const { host, worker } = await mount()
  for (const spec of NOT_PYPI) {
    await assert.rejects(worker.request('packages.planInstall', { envId: 'default', packages: ['dlt', spec] }), refusedAsNotPypi)
    await assert.rejects(worker.request('packages.planInlineDep', { notebook: '/w/a.py', packages: [spec] }), refusedAsNotPypi)
  }
  assert.equal(Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length, 0)
  await worker.deactivate()
})

// --- silent read-only calls run from a plugin-owned empty folder, so a planted archive is never found ---
const QUIET = '/home/u/.orca-marimo/empty'

test('packages.missing runs the import scan from the empty plugin folder', async () => {
  const { worker, deps } = await mount({ commands: { [scanKey(DEFAULT_PY, '/w/a.py')]: scanOut([]) } })
  await worker.request('packages.missing', { notebook: '/w/a.py' })
  assert.equal(deps.cwds.get(scanKey(DEFAULT_PY, '/w/a.py')), QUIET)
  await worker.deactivate()
})

test('packages.installed, packages.preview and packages.health run uv from the empty plugin folder', async () => {
  const { worker, deps } = await mount({
    files: HAS_PYTHON,
    commands: {
      [LIST_KEY]: ok('[]'),
      [previewKey('tabulate')]: { code: 0, stdout: '', stderr: '' },
      [CHECK_KEY]: ok('')
    }
  })
  await worker.request('packages.installed', { envId: 'default' })
  await worker.request('packages.preview', { envId: 'default', spec: 'tabulate' })
  await worker.request('packages.health', { envId: 'default' })
  for (const key of [LIST_KEY, previewKey('tabulate'), CHECK_KEY]) assert.equal(deps.cwds.get(key), QUIET, key)
  assert.equal(await deps.fs.exists(QUIET), true)
  assert.equal(deps.modes.get(QUIET), 0o700)
  await worker.deactivate()
})

test('packages.planInlineDep names the outside-index entries the notebook already has: uv add builds those too', async () => {
  const evil = INLINE.replace('["numpy"]', '["numpy", "x @ https://attacker.example/x.tar.gz"]')
  const { worker } = await mount({ files: { '/w/a.py': evil, '/w/b.py': INLINE } })
  const plan = (await worker.request('packages.planInlineDep', { notebook: '/w/a.py', packages: ['dlt'] })) as CommandPlan
  const warning = plan.warnings.find((w) => w.includes('- x @ https://attacker.example/x.tar.gz'))
  assert.ok(warning?.includes('outside the default package index') && !warning.includes('- numpy'), plan.warnings.join('|'))
  const plain = (await worker.request('packages.planInlineDep', { notebook: '/w/b.py', packages: ['dlt'] })) as CommandPlan
  assert.deepEqual(plain.warnings, ['This edits the notebook file.', 'Downloads the packages from PyPI'])
  await worker.deactivate()
})

test('packages.planInlineDep on a notebook that cannot be read is invalid_path: nothing unreviewed is planned', async () => {
  const { host, worker } = await mount()
  await assert.rejects(worker.request('packages.planInlineDep', { notebook: '/w/gone.py', packages: ['dlt'] }), code('invalid_path'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('packages.preview of a package published only as source says needsBuild instead of building it', async () => {
  const { worker } = await mount({
    files: HAS_PYTHON,
    commands: { [previewKey('only')]: { code: 1, stdout: '', stderr: await fixture('dry-run-no-wheel.txt') } }
  })
  assert.deepEqual(await worker.request('packages.preview', { envId: 'default', spec: 'only' }), { changes: [], needsBuild: true })
  await worker.deactivate()
})
