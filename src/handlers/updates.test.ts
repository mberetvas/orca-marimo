import type { OrcaWorkerApi } from 'orca/worker'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import type { CommandPlan, EnvRecord } from '../protocol'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const nbText = (version: string | null) =>
  `import marimo\n\n${version === null ? '' : `__generated_with = "${version}"\n`}app = marimo.App(width="medium")\n`
const ws = (id: string, path: string) => ({
  id,
  kind: 'worktree',
  name: id,
  project: 'proj',
  projectId: 'p1',
  path,
  branch: 'main',
  hostId: 'local'
})
const EXISTING: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
const UNLOCKED: EnvRecord = { ...EXISTING, allowChanges: true }
const ok = (stdout: string, stderr = ''): RunResult => ({ code: 0, stdout, stderr })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const fixture = (name: string) => nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))

const ENV = '/home/u/.orca-marimo/envs/default'
const HAS_PYTHON = { [`${ENV}/bin/python`]: '' }
const uv = (...argv: string[]) => joinCommand(['uv', 'pip', ...argv])
const outdatedKey = (env = ENV) => uv('list', '--no-config', '-p', env, '--outdated', '--format', 'json')
const marimoKey = (env = ENV) => joinCommand([`${env}/bin/marimo`, '--version'])
const upgradeArgs = (names: string[]) => [...names.flatMap((n) => ['--upgrade-package', n]), ...names]
const upgradeKey = (names: string[], env = ENV) => uv('install', '--no-config', '-p', env, '--no-build', ...upgradeArgs(names))
const dryKey = (names: string[], env = ENV) => uv('install', '--no-config', '-p', env, '--dry-run', '--no-build', ...upgradeArgs(names))
const checkKey = (pairs: string[], env = ENV) =>
  joinCommand([`${env}/bin/python`, '-I', '/plugin/python/check_constraints.py', ...pairs])
const NO_CONFLICTS = ok('{"conflicts":[],"unverifiable":[]}')
const constraint = (over: Record<string, string> = {}) => ({
  package: 'pymdown-extensions',
  to: '13.1.2',
  dependent: 'marimo',
  requires: '>=10.21.2,<12',
  violated: '<12',
  ...over
})
const verdict = (conflicts: object[], unverifiable: object[] = []) => ok(JSON.stringify({ conflicts, unverifiable }))
const QUIET = '/home/u/.orca-marimo/empty'
const checkRuns = (deps: { ran: string[] }) => deps.ran.filter((k) => k.includes('check_constraints.py'))
const withoutChecks = (deps: { ran: string[] }) => deps.ran.filter((k) => !k.includes('check_constraints.py'))
const PIP_CHECK = (env = ENV) => uv('check', '--no-config', '-p', env)
const outdatedRow = (name: string, version: string, latest: string) => ({
  name,
  version,
  latest_version: latest,
  latest_filetype: 'wheel'
})
const outdatedJson = (...rows: ReturnType<typeof outdatedRow>[]) => JSON.stringify(rows)

const LIBRARY = '/home/u/Orca Marimo/notebooks'
const FILES = {
  ...HAS_PYTHON,
  '/w/a.py': nbText('0.25.2'),
  '/w/old.py': nbText('0.25.1'),
  '/w/none.py': nbText(null),
  '/w2/other.py': nbText('0.20.0'),
  [`${LIBRARY}/lib.py`]: nbText('0.24.0')
}

async function mount(
  opts: {
    storage?: Record<string, unknown>
    files?: Record<string, string>
    commands?: Record<string, RunResult>
    focused?: string | null
  } = {}
) {
  const focused = opts.focused === undefined ? 'w1' : opts.focused
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws('w1', '/w'), ws('w2', '/w2')], truncated: false },
      'workspace.readContext':
        focused === null ? null : { workspaceId: focused, branch: 'main', displayName: 'w', terminals: [] },
      'terminal.create': { terminalId: 't1' }
    },
    storage: opts.storage as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({ orca, files: opts.files ?? FILES, commands: opts.commands })
        // The requirements check answers "no conflicts" unless a test gives it an answer.
        const run = deps.run.run
        deps.run.run = async (cmd, args, o) => {
          const key = joinCommand([cmd, ...args])
          if (opts.commands?.[key] === undefined && args[1]?.endsWith('check_constraints.py')) {
            deps.ran.push(key)
            deps.cwds.set(key, o?.cwd)
            return NO_CONFLICTS
          }
          return run(cmd, args, o)
        }
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const plans = (host: ReturnType<typeof mockHost>) =>
  Object.keys(host.data().storage).filter((k) => k.startsWith('plans:')).length

// --- updates.list ---

test('updates.list reports the outdated packages, marimo and the notebooks older than its installed version', async () => {
  const { worker, deps } = await mount({
    commands: { [outdatedKey()]: ok(outdatedJson(outdatedRow('marimo', '0.25.2', '0.26.0'), outdatedRow('polars', '1.0', '1.2'))) }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as {
    outdated: unknown
    marimo: unknown
    olderNotebooks: string[]
    snapshot: unknown
  }
  assert.deepEqual(out.outdated, [
    { name: 'marimo', version: '0.25.2', latest: '0.26.0', heldBackBy: null },
    { name: 'polars', version: '1.0', latest: '1.2', heldBackBy: null }
  ])
  assert.deepEqual(out.marimo, { installed: '0.25.2', latest: '0.26.0' })
  // The focused workspace (w1) and the library; not the other workspace. 0.25.2 itself is not older.
  assert.deepEqual([...out.olderNotebooks].sort(), ['/home/u/Orca Marimo/notebooks/lib.py', '/w/none.py', '/w/old.py'])
  assert.equal(out.snapshot, null)
  assert.deepEqual(withoutChecks(deps), [outdatedKey()], 'marimo --version is only needed when marimo is not outdated')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('updates.list reads the real uv output, and a marimo that is not outdated reports itself as latest', async () => {
  const { worker } = await mount({
    commands: { [outdatedKey()]: ok(await fixture('outdated.json')), [marimoKey()]: ok('0.26.0\n') }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as {
    outdated: unknown
    marimo: unknown
    olderNotebooks: string[]
  }
  assert.deepEqual(out.outdated, [
    { name: 'pymdown-extensions', version: '11.0.2', latest: '13.1.2', heldBackBy: null }
  ])
  assert.deepEqual(out.marimo, { installed: '0.26.0', latest: '0.26.0' })
  assert.equal(out.olderNotebooks.length, 4, 'compared with the installed 0.26.0, all four are older')
  await worker.deactivate()
})

test('updates.list without a marimo in the env: no versions and no older notebooks', async () => {
  const { worker } = await mount({ commands: { [outdatedKey()]: ok('[]') } })
  const out = await worker.request('updates.list', { envId: 'default' })
  assert.deepEqual(out, { outdated: [], marimo: { installed: '', latest: null }, olderNotebooks: [], snapshot: null })
  await worker.deactivate()
})

test('updates.list with no focused workspace looks at the library only', async () => {
  const { worker } = await mount({
    focused: null,
    commands: { [outdatedKey()]: ok(outdatedJson(outdatedRow('marimo', '0.25.2', '0.26.0'))) }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as { olderNotebooks: string[] }
  assert.deepEqual(out.olderNotebooks, ['/home/u/Orca Marimo/notebooks/lib.py'])
  await worker.deactivate()
})

test('updates.list says when an undo snapshot exists', async () => {
  const { worker } = await mount({
    storage: { 'snapshot:default': { at: 42, freeze: 'marimo==0.25.2\n' } },
    commands: { [outdatedKey()]: ok('[]'), [marimoKey()]: ok('0.26.0') }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as { snapshot: unknown }
  assert.deepEqual(out.snapshot, { at: 42 })
  await worker.deactivate()
})

test('updates.list works on a locked env (read-only); an unknown env or one with no python is env_missing', async () => {
  const locked = await mount({
    storage: { envs: [EXISTING] },
    files: { '/p/.venv/bin/python': '' },
    commands: { [outdatedKey('/p/.venv')]: ok('[]'), [marimoKey('/p/.venv')]: ok('0.26.0') }
  })
  await locked.worker.request('updates.list', { envId: 'existing:ab' })
  await locked.worker.deactivate()
  const none = await mount({ files: {} })
  await assert.rejects(none.worker.request('updates.list', { envId: 'nope' }), code('env_missing'))
  await assert.rejects(none.worker.request('updates.list', { envId: 'default' }), code('env_missing'))
  assert.deepEqual(none.deps.ran, [])
  await none.worker.deactivate()
})

test('updates.list: uv failing (offline) is pip_failed with its message', async () => {
  const { worker } = await mount({
    commands: { [outdatedKey()]: { code: 2, stdout: '', stderr: 'Using Python 3.12\nerror: Failed to fetch index\n' } }
  })
  await assert.rejects(worker.request('updates.list', { envId: 'default' }), (e) =>
    code('pip_failed')(e) && String(e).includes('Failed to fetch index') && !String(e).includes('Using Python')
  )
  await worker.deactivate()
})

// --- updates.list: rows held back by an installed dependent ---

const PYMDOWN = ok(outdatedJson(outdatedRow('pymdown-extensions', '11.0.2', '13.1.2'), outdatedRow('polars', '1.0', '1.2')))
const PAIRS = ['pymdown-extensions==13.1.2', 'polars==1.2']

test('updates.list marks an outdated row that an installed package forbids, and leaves the others null', async () => {
  const { worker, deps } = await mount({
    commands: { [outdatedKey()]: PYMDOWN, [marimoKey()]: ok('0.26.0'), [checkKey(PAIRS)]: verdict([constraint()]) }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as { outdated: { name: string; heldBackBy: string | null }[] }
  assert.deepEqual(out.outdated.map((o) => [o.name, o.heldBackBy]), [['pymdown-extensions', 'marimo (<12)'], ['polars', null]])
  assert.deepEqual(checkRuns(deps), [checkKey(PAIRS)], 'one check for all outdated rows, against their latest versions')
  await worker.deactivate()
})

test('updates.list names every dependent that holds a row back', async () => {
  const { worker } = await mount({
    commands: {
      [outdatedKey()]: PYMDOWN,
      [marimoKey()]: ok('0.26.0'),
      [checkKey(PAIRS)]: verdict([constraint(), constraint({ dependent: 'other', violated: '<13', requires: '<13' })])
    }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as { outdated: { heldBackBy: string | null }[] }
  assert.equal(out.outdated[0].heldBackBy, 'marimo (<12), other (<13)')
  await worker.deactivate()
})

test('updates.list runs no check when nothing is outdated', async () => {
  const { worker, deps } = await mount({ commands: { [outdatedKey()]: ok('[]'), [marimoKey()]: ok('0.26.0') } })
  await worker.request('updates.list', { envId: 'default' })
  assert.deepEqual(checkRuns(deps), [])
  await worker.deactivate()
})

test('updates.list still lists the outdated rows when the requirements check fails', async () => {
  const { worker } = await mount({
    commands: {
      [outdatedKey()]: PYMDOWN,
      [marimoKey()]: ok('0.26.0'),
      [checkKey(PAIRS)]: { code: 1, stdout: '', stderr: 'boom\n' }
    }
  })
  const out = (await worker.request('updates.list', { envId: 'default' })) as { outdated: { heldBackBy: string | null }[] }
  assert.deepEqual(out.outdated.map((o) => o.heldBackBy), [null, null])
  await worker.deactivate()
})

// --- updates.planUpgrade ---

const THREE = ['numpy', 'polars', 'pandas']
const THREE_DRY = ' - numpy==1.0\n + numpy==2.0\n - polars==1.0\n + polars==1.2\n - pandas==2.0\n + pandas==2.3\n'

test('updates.planUpgrade makes one command for every name and lists every dry-run change as a warning', async () => {
  const { host, worker, deps } = await mount({
    commands: { [dryKey(THREE)]: ok('', `Using Python 3.12\nResolved 3 packages\n${THREE_DRY}`) }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names: THREE })) as CommandPlan
  assert.deepEqual(plan.commands, [upgradeKey(THREE), PIP_CHECK()])
  assert.deepEqual(plan.warnings, ['~ numpy 1.0 -> 2.0', '~ polars 1.0 -> 1.2', '~ pandas 2.0 -> 2.3'])
  assert.equal(plan.kind, 'upgrade')
  assert.equal(plan.envId, 'default')
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  assert.deepEqual(withoutChecks(deps), [dryKey(THREE)], 'only the dry run runs; the upgrade waits for Confirm')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('updates.planUpgrade lists a dependency that is new or removed, not just the named packages', async () => {
  const { worker } = await mount({
    commands: { [dryKey(['a'])]: ok('', ' + helper==1.0\n - old==1.0\n - a==1.0\n + a==2.0\n') }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names: ['a'] })) as CommandPlan
  assert.deepEqual(plan.warnings, ['+ helper 1.0', '- old 1.0', '~ a 1.0 -> 2.0'])
  await worker.deactivate()
})

test('updates.planUpgrade with marimo warns about the notebooks it can rewrite and about running servers', async () => {
  const { worker } = await mount({
    commands: { [dryKey(['marimo', 'polars'])]: ok('', ' - marimo==0.25.2\n + marimo==0.26.0\n - polars==1.0\n + polars==1.2\n') }
  })
  const plan = (await worker.request('updates.planUpgrade', {
    envId: 'default',
    names: ['marimo', 'polars']
  })) as CommandPlan
  assert.deepEqual(plan.commands, [upgradeKey(['marimo', 'polars']), PIP_CHECK()])
  assert.equal(plan.warnings.length, 4)
  assert.deepEqual(plan.warnings.slice(0, 2), ['~ marimo 0.25.2 -> 0.26.0', '~ polars 1.0 -> 1.2'])
  // Every notebook of the focused workspace and the library made with a marimo older than the new 0.26.0.
  const rewrite = plan.warnings[2]
  assert.ok(rewrite.startsWith('Updating marimo can rewrite these notebooks on next save: '), rewrite)
  for (const name of ['a.py', 'old.py', 'none.py', 'lib.py']) assert.ok(rewrite.includes(name), `${name} in ${rewrite}`)
  assert.ok(!rewrite.includes('other.py'), 'the other workspace is not scanned')
  assert.equal(plan.warnings[3], 'Restart running marimo servers to use the new version.')
  await worker.deactivate()
})

test('updates.planUpgrade with marimo leaves out the notebook list when none is older, but keeps the restart note', async () => {
  const { worker } = await mount({
    files: { ...HAS_PYTHON, '/w/a.py': nbText('0.26.0') },
    commands: { [dryKey(['marimo'])]: ok('', ' - marimo==0.25.2\n + marimo==0.26.0\n') }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names: ['marimo'] })) as CommandPlan
  assert.deepEqual(plan.warnings, ['~ marimo 0.25.2 -> 0.26.0', 'Restart running marimo servers to use the new version.'])
  await worker.deactivate()
})

test('updates.planUpgrade on a locked env rejects env_locked and runs nothing', async () => {
  const { host, worker, deps } = await mount({ storage: { envs: [EXISTING] }, files: { '/p/.venv/bin/python': '' } })
  await assert.rejects(worker.request('updates.planUpgrade', { envId: 'existing:ab', names: ['a'] }), code('env_locked'))
  assert.deepEqual(deps.ran, [])
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planUpgrade on an unlocked existing env uses that env', async () => {
  const dry = uv('install', '--no-config', '-p', '/p/.venv', '--dry-run', '--no-build', '--upgrade-package', 'a', 'a')
  const { worker } = await mount({
    storage: { envs: [UNLOCKED] },
    files: { '/p/.venv/bin/python': '' },
    commands: { [dry]: ok('', ' - a==1\n + a==2\n') }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'existing:ab', names: ['a'] })) as CommandPlan
  assert.deepEqual(plan.commands, [
    uv('install', '--no-config', '-p', '/p/.venv', '--no-build', '--upgrade-package', 'a', 'a'),
    PIP_CHECK('/p/.venv')
  ])
  await worker.deactivate()
})

test('updates.planUpgrade refuses an unknown env, an empty list and names that are not plain PyPI requirements', async () => {
  const { host, worker, deps } = await mount({ files: HAS_PYTHON })
  await assert.rejects(worker.request('updates.planUpgrade', { envId: 'nope', names: ['a'] }), code('env_missing'))
  for (const names of [
    [],
    [''],
    ['-r evil'],
    ['--index-url=x'],
    ['a', 'https://example.com/p.whl'],
    ['git+https://github.com/o/r.git'],
    ['./pkg'],
    ['/abs/pkg'],
    ['pkg @ https://example.com/p.whl']
  ]) {
    await assert.rejects(worker.request('updates.planUpgrade', { envId: 'default', names }), code('invalid_name'))
  }
  await assert.rejects(
    worker.request('updates.planUpgrade', { envId: 'default', names: ['git+https://x/y.git'] }),
    (e) => String(e).includes('Only package names from PyPI are supported here.')
  )
  assert.deepEqual(deps.ran, [], 'nothing is resolved for a refused name')
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planUpgrade: a failed dry run is pip_failed, and a dry run with no changes makes no plan', async () => {
  const { host, worker } = await mount({
    commands: {
      [dryKey(['zzz'])]: { code: 1, stdout: '', stderr: 'Using Python 3.12\n  x No solution found when resolving dependencies\n' },
      [dryKey(['a'])]: ok('', 'Resolved 1 package in 1ms\nAudited 1 package in 0.1ms\n')
    }
  })
  await assert.rejects(worker.request('updates.planUpgrade', { envId: 'default', names: ['zzz'] }), (e) =>
    code('pip_failed')(e) && String(e).includes('No solution found')
  )
  await assert.rejects(worker.request('updates.planUpgrade', { envId: 'default', names: ['a'] }), code('pip_failed'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planUpgrade warns "Breaks <dependent>" for an installed package the upgrade would break', async () => {
  const names = ['pymdown-extensions']
  const { worker, deps } = await mount({
    commands: {
      [dryKey(names)]: ok('', ' - pymdown-extensions==11.0.2\n + pymdown-extensions==13.1.2\n'),
      [checkKey(['pymdown-extensions==13.1.2'])]: verdict([constraint()])
    }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names })) as CommandPlan
  assert.deepEqual(plan.warnings, [
    'Breaks marimo (needs pymdown-extensions>=10.21.2,<12)',
    '~ pymdown-extensions 11.0.2 -> 13.1.2'
  ])
  assert.deepEqual(checkRuns(deps), [checkKey(['pymdown-extensions==13.1.2'])])
  await worker.deactivate()
})

test('updates.planUpgrade checks every package the dry run changes, but not the removed ones', async () => {
  const names = ['a', 'b']
  const { worker, deps } = await mount({
    commands: { [dryKey(names)]: ok('', ' - a==1\n + a==2\n + helper==1.0\n - gone==1\n - b==1\n + b==1.5\n') }
  })
  await worker.request('updates.planUpgrade', { envId: 'default', names })
  assert.deepEqual(checkRuns(deps), [checkKey(['a==2', 'helper==1.0', 'b==1.5'])])
  await worker.deactivate()
})

test('updates.planUpgrade says what it could not check', async () => {
  const names = ['x']
  const { worker } = await mount({
    commands: {
      [dryKey(names)]: ok('', ' - x==1\n + x==2\n'),
      [checkKey(['x==2'])]: verdict([], [constraint({ package: 'x', to: '2', dependent: 'app', requires: '===1', violated: '===1' })])
    }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names })) as CommandPlan
  assert.deepEqual(plan.warnings, ["Could not check app's requirement x===1", '~ x 1 -> 2'])
  await worker.deactivate()
})

test('updates.planUpgrade does not report a dependent the same plan upgrades or removes: uv resolved it with the rest', async () => {
  const names = ['marimo', 'pymdown-extensions']
  const { worker } = await mount({
    commands: {
      [dryKey(names)]: ok('', ' - marimo==0.25.2\n + marimo==0.27.0\n - pymdown-extensions==11.0.2\n + pymdown-extensions==13.1.2\n'),
      [checkKey(['marimo==0.27.0', 'pymdown-extensions==13.1.2'])]: verdict([
        constraint(),
        constraint({ package: 'marimo', to: '0.27.0', dependent: 'marimo-lens', requires: '<0.27', violated: '<0.27' })
      ])
    }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names })) as CommandPlan
  assert.ok(!plan.warnings.includes('Breaks marimo (needs pymdown-extensions>=10.21.2,<12)'), 'marimo is upgraded in this plan')
  assert.ok(plan.warnings.includes('Breaks marimo-lens (needs marimo<0.27)'), 'marimo-lens stays at its version')
  await worker.deactivate()
})

test('updates.planUpgrade still makes the plan when the requirements check fails, and says so', async () => {
  const names = ['a']
  const { worker } = await mount({
    commands: {
      [dryKey(names)]: ok('', ' - a==1\n + a==2\n'),
      [checkKey(['a==2'])]: { code: 1, stdout: '', stderr: 'Traceback\nValueError: boom\n' }
    }
  })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names })) as CommandPlan
  assert.deepEqual(plan.warnings, ["Could not check the installed packages' requirements: ValueError: boom", '~ a 1 -> 2'])
  assert.deepEqual(plan.commands, [upgradeKey(names), PIP_CHECK()])
  await worker.deactivate()
})

test('updates.planUpgrade ends with uv pip check on the env', async () => {
  const names = ['a']
  const { worker } = await mount({ commands: { [dryKey(names)]: ok('', ' - a==1\n + a==2\n') } })
  const plan = (await worker.request('updates.planUpgrade', { envId: 'default', names })) as CommandPlan
  assert.equal(plan.commands.length, 2)
  assert.equal(plan.commands[1], "'uv' 'pip' 'check' '--no-config' '-p' '/home/u/.orca-marimo/envs/default'")
  await worker.deactivate()
})

// --- updates.planPin ---

test('updates.planPin plans uv pip install name==version, stored but not run', async () => {
  const { host, worker, deps } = await mount()
  const plan = (await worker.request('updates.planPin', { envId: 'default', name: 'polars', version: '1.2.3' })) as CommandPlan
  assert.deepEqual(plan.commands, [uv('install', '--no-config', '-p', ENV, 'polars==1.2.3'), PIP_CHECK()])
  assert.equal(plan.envId, 'default')
  assert.equal(plan.kind, 'upgrade', 'a pin changes versions, so it takes an undo snapshot like an upgrade')
  assert.ok(plan.title.includes('polars') && plan.title.includes('1.2.3'))
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  assert.deepEqual(withoutChecks(deps), [])
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('running a pin plan takes the undo snapshot first (uv pip freeze), then opens the terminal', async () => {
  const freezeKey = uv('freeze', '--no-config', '-p', ENV)
  const { host, worker, deps } = await mount({ commands: { [freezeKey]: ok('polars==1.0.0\n') } })
  const plan = (await worker.request('updates.planPin', { envId: 'default', name: 'polars', version: '1.2.3' })) as CommandPlan
  assert.equal(plan.kind, 'upgrade')
  await worker.request('plan.run', { id: plan.id })
  assert.deepEqual(withoutChecks(deps), [freezeKey])
  assert.deepEqual(host.data().storage['snapshot:default'], { at: 1_000_000, freeze: 'polars==1.0.0\n' })
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('updates.planPin accepts pre-release, post-release, local and epoch versions', async () => {
  const { worker } = await mount()
  for (const version of ['1.0rc1', '2.0.post1', '1.0+cu121', '1!2.0', '0.26.0.dev3']) {
    await worker.request('updates.planPin', { envId: 'default', name: 'x', version })
  }
  await worker.deactivate()
})

test('updates.planPin refuses a version that is not a version, and a name that is not a plain PyPI name', async () => {
  const { host, worker } = await mount()
  for (const version of ['', ' ', '-1', '1.0 --index-url=x', '1.0;rm', '=1.0', '.1', '1.0\n2', 'https://x/y', '1/2']) {
    await assert.rejects(worker.request('updates.planPin', { envId: 'default', name: 'polars', version }), code('invalid_name'))
  }
  for (const name of ['', '-e', 'a b', 'https://x/y.whl', 'git+https://x/y.git', './p', '/abs', 'pkg @ https://x/y', 'a>=1']) {
    await assert.rejects(worker.request('updates.planPin', { envId: 'default', name, version: '1.0' }), code('invalid_name'))
  }
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planPin on a locked env rejects env_locked; an unknown env is env_missing', async () => {
  const { host, worker } = await mount({ storage: { envs: [EXISTING] } })
  await assert.rejects(worker.request('updates.planPin', { envId: 'existing:ab', name: 'a', version: '1' }), code('env_locked'))
  await assert.rejects(worker.request('updates.planPin', { envId: 'nope', name: 'a', version: '1' }), code('env_missing'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planPin warns when an installed package forbids the pinned version, and ends with uv pip check', async () => {
  const { worker, deps } = await mount({
    commands: { [checkKey(['pymdown-extensions==13.1.2'])]: verdict([constraint()]) }
  })
  const plan = (await worker.request('updates.planPin', {
    envId: 'default',
    name: 'pymdown-extensions',
    version: '13.1.2'
  })) as CommandPlan
  assert.equal(plan.warnings[0], 'Breaks marimo (needs pymdown-extensions>=10.21.2,<12)')
  assert.deepEqual(plan.commands, [uv('install', '--no-config', '-p', ENV, 'pymdown-extensions==13.1.2'), PIP_CHECK()])
  assert.deepEqual(deps.ran, [checkKey(['pymdown-extensions==13.1.2'])], 'only the check runs; the pin waits for Confirm')
  await worker.deactivate()
})

test('updates.planPin says what it could not check, and when the check itself failed', async () => {
  const { worker } = await mount({
    commands: {
      [checkKey(['x==2'])]: verdict([], [constraint({ package: 'x', to: '2', dependent: 'app', requires: '===1', violated: '===1' })]),
      [checkKey(['y==2'])]: { code: 127, stdout: '', stderr: 'python: command not found' }
    }
  })
  const x = (await worker.request('updates.planPin', { envId: 'default', name: 'x', version: '2' })) as CommandPlan
  assert.ok(x.warnings.includes("Could not check app's requirement x===1"))
  const y = (await worker.request('updates.planPin', { envId: 'default', name: 'y', version: '2' })) as CommandPlan
  assert.ok(y.warnings.some((w) => w.startsWith("Could not check the installed packages' requirements")))
  await worker.deactivate()
})

// --- updates.planUndo ---

const SNAPSHOT_DIR = '/home/u/.orca-marimo/snapshots'

test('updates.planUndo with no snapshot rejects and stores no plan', async () => {
  const { host, worker } = await mount()
  await assert.rejects(worker.request('updates.planUndo', { envId: 'default' }), code('no_snapshot'))
  assert.equal(plans(host), 0)
  await worker.deactivate()
})

test('updates.planUndo writes the snapshot to a private file and plans uv pip install -r on it', async () => {
  const freeze = 'marimo==0.25.2\nnumpy==2.0.0\n'
  const { host, worker, deps } = await mount({ storage: { 'snapshot:default': { at: 123, freeze } } })
  const plan = (await worker.request('updates.planUndo', { envId: 'default' })) as CommandPlan
  const file = `${SNAPSHOT_DIR}/default-123.txt`
  assert.deepEqual(plan.commands, [uv('install', '--no-config', '-p', ENV, '-r', file)])
  assert.equal(plan.kind, 'undo')
  assert.equal(plan.envId, 'default')
  assert.equal(await deps.fs.readText(file), freeze)
  assert.equal(deps.modes.get(file), 0o600)
  assert.equal(deps.modes.get(SNAPSHOT_DIR), 0o700)
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran, [])
  await worker.deactivate()
})

test('updates.planUndo passes over a newest snapshot that matches the env (the last update changed nothing)', async () => {
  const before = 'marimo==0.25.2\n'
  const current = 'marimo==0.26.0\n'
  const { host, worker, deps } = await mount({
    storage: { 'snapshot:default': { at: 2, freeze: current, previous: { at: 1, freeze: before } } },
    commands: { [uv('freeze', '--no-config', '-p', ENV)]: ok(current) }
  })
  const plan = (await worker.request('updates.planUndo', { envId: 'default' })) as CommandPlan
  assert.deepEqual(plan.commands, [uv('install', '--no-config', '-p', ENV, '-r', `${SNAPSHOT_DIR}/default-1.txt`)])
  assert.equal(plan.undoDrops, 2)
  assert.ok(plan.warnings[0].includes(new Date(1).toISOString()), plan.warnings[0])
  assert.equal(await deps.fs.readText(`${SNAPSHOT_DIR}/default-1.txt`), before)
  assert.deepEqual(host.data().storage[`plans:${plan.id}`], plan)
  await worker.deactivate()
})

test('updates.planUndo on a locked env rejects env_locked before writing the file', async () => {
  const { worker, deps } = await mount({
    storage: { envs: [EXISTING], 'snapshot:existing:ab': { at: 1, freeze: 'a==1\n' } }
  })
  await assert.rejects(worker.request('updates.planUndo', { envId: 'existing:ab' }), code('env_locked'))
  assert.equal(await deps.fs.exists(`${SNAPSHOT_DIR}/existing:ab-1.txt`), false)
  await worker.deactivate()
})

test('updates.planUndo for an unknown env is env_missing', async () => {
  const { worker } = await mount()
  await assert.rejects(worker.request('updates.planUndo', { envId: 'nope' }), code('env_missing'))
  await worker.deactivate()
})

test('updates.list runs uv pip list and the requirements helper from the empty plugin folder, never the process cwd', async () => {
  const { worker, deps } = await mount({
    commands: { [outdatedKey()]: PYMDOWN, [marimoKey()]: ok('0.26.0') }
  })
  await worker.request('updates.list', { envId: 'default' })
  assert.equal(deps.cwds.get(outdatedKey()), QUIET)
  assert.equal(deps.cwds.get(checkKey(PAIRS)), QUIET)
  assert.equal(await deps.fs.exists(QUIET), true)
  assert.equal(deps.modes.get(QUIET), 0o700)
  await worker.deactivate()
})

test('updates.planUpgrade runs the dry run and the requirements helper from the empty plugin folder', async () => {
  const names = ['pymdown-extensions']
  const { worker, deps } = await mount({
    commands: { [dryKey(names)]: ok('', ' - pymdown-extensions==11.0.2\n + pymdown-extensions==13.1.2\n') }
  })
  await worker.request('updates.planUpgrade', { envId: 'default', names })
  assert.equal(deps.cwds.get(dryKey(names)), QUIET)
  assert.equal(deps.cwds.get(checkKey(['pymdown-extensions==13.1.2'])), QUIET)
  await worker.deactivate()
})

test('updates.planPin runs its requirements helper from the empty plugin folder', async () => {
  const { worker, deps } = await mount()
  await worker.request('updates.planPin', { envId: 'default', name: 'polars', version: '1.2.3' })
  assert.equal(deps.cwds.get(checkKey(['polars==1.2.3'])), QUIET)
  await worker.deactivate()
})

test('updates.planUpgrade says how to get a release published only as source, and never builds one unasked', async () => {
  const { host, worker } = await mount({
    commands: {
      [dryKey(['only'])]: { code: 1, stdout: '', stderr: await fixture('dry-run-no-wheel.txt') },
      [dryKey(['srcpkg'])]: ok('', 'Resolved 1 package in 1ms\n')
    }
  })
  await assert.rejects(
    worker.request('updates.planUpgrade', { envId: 'default', names: ['only'] }),
    (e) => code('needs_build')(e) && String(e).includes('Pin')
  )
  await assert.rejects(
    worker.request('updates.planUpgrade', { envId: 'default', names: ['srcpkg'] }),
    (e) => code('pip_failed')(e) && String(e).includes('Pin')
  )
  assert.equal(plans(host), 0)
  await worker.deactivate()
})
