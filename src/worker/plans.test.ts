import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { CommandPlan, EnvRecord } from '../protocol'
import { activateWith } from '../worker'
import { joinCommand } from '../core/shell'
import { fakeDeps } from './fake-deps'
import type { RunResult } from './runner'
import { runPlan, savePlan } from './plans'

const LOCKED: EnvRecord = { id: 'ex1', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
const PLAN: Omit<CommandPlan, 'id'> = {
  title: 'Install polars',
  commands: ["'uv' 'pip' 'install' 'polars'", "'echo' 'done'"],
  warnings: [],
  kind: 'install'
}

async function setup(
  opts: { storage?: Record<string, unknown>; results?: Record<string, unknown>; commands?: Record<string, RunResult> } = {}
) {
  const host = mockHost({
    results: { 'terminal.create': { terminalId: 't1' }, ...opts.results },
    storage: opts.storage as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWith(orca, (deps = fakeDeps({ orca, commands: opts.commands }))) } as any,
    { host }
  )
  return { host, worker, deps }
}

const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c

test('savePlan gives the plan a 12 char id and stores it under plans:<id>', async () => {
  const { host, worker, deps } = await setup()
  const plan = await savePlan(
    { ...deps, randomToken: () => 'abcdefghijklmnopqrstuvwxyz' },
    PLAN
  )
  assert.equal(plan.id, 'abcdefghijkl')
  assert.deepEqual(host.data().storage['plans:abcdefghijkl'], plan)
  await worker.deactivate()
})

test('runPlan joins the commands with && in a terminal titled by the plan, then forgets it', async () => {
  const { host, worker, deps } = await setup()
  const plan = await savePlan(deps, PLAN)
  assert.deepEqual(await runPlan(deps, plan.id, 'w1'), { terminalId: 't1' })
  assert.deepEqual(host.callsOf('terminal.create'), [
    {
      workspaceId: 'w1',
      title: 'Install polars',
      command: "'uv' 'pip' 'install' 'polars' && 'echo' 'done'"
    }
  ])
  assert.equal(host.data().storage[`plans:${plan.id}`], undefined)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runPlan on an unknown id rejects plan_unknown', async () => {
  const { host, worker, deps } = await setup()
  await assert.rejects(runPlan(deps, 'nope', 'w1'), code('plan_unknown'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('runPlan re-checks the lock: a locked existing env rejects env_locked and opens no terminal', async () => {
  const { host, worker, deps } = await setup({ storage: { envs: [LOCKED] } })
  const plan = await savePlan(deps, { ...PLAN, envId: 'ex1' })
  await assert.rejects(runPlan(deps, plan.id, 'w1'), code('env_locked'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.ok(host.data().storage[`plans:${plan.id}`], 'the plan is kept')
  await worker.deactivate()
})

test('runPlan runs a plan on an unlocked existing env', async () => {
  const { host, worker, deps } = await setup({ storage: { envs: [{ ...LOCKED, allowChanges: true }] } })
  const plan = await savePlan(deps, { ...PLAN, envId: 'ex1' })
  await runPlan(deps, plan.id, 'w1')
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('runPlan on an env that no longer exists rejects env_missing', async () => {
  const { host, worker, deps } = await setup()
  const plan = await savePlan(deps, { ...PLAN, envId: 'gone' })
  await assert.rejects(runPlan(deps, plan.id, 'w1'), code('env_missing'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

const CREATE: Omit<CommandPlan, 'id'> = {
  title: 'Create env a',
  commands: ["'uv' 'venv' '--no-project' '--no-config' '/e/a'"],
  warnings: [],
  kind: 'env-create',
  record: { id: 'a', name: 'a', path: '/e/a', kind: 'plugin', allowChanges: false }
}

test('runPlan of an env-create plan saves its record when the terminal starts', async () => {
  const { host, worker, deps } = await setup({ storage: { envs: [LOCKED] } })
  const plan = await savePlan(deps, CREATE)
  await runPlan(deps, plan.id, 'w1')
  assert.deepEqual(host.data().storage.envs, [LOCKED, CREATE.record])
  await worker.deactivate()
})

test('runPlan of an env-create plan replaces an existing record of the same id', async () => {
  const old = { ...CREATE.record!, path: '/old/a' }
  const { host, worker, deps } = await setup({ storage: { envs: [old] } })
  const plan = await savePlan(deps, CREATE)
  await runPlan(deps, plan.id, 'w1')
  assert.deepEqual(host.data().storage.envs, [CREATE.record])
  await worker.deactivate()
})

test('runPlan of an env-create plan saves nothing when the terminal fails to open', async () => {
  const { host, worker, deps } = await setup({
    results: {
      'terminal.create': () => {
        throw hostError('action_failed', 'no terminal')
      }
    }
  })
  const plan = await savePlan(deps, CREATE)
  await assert.rejects(runPlan(deps, plan.id, 'w1'))
  assert.equal(host.data().storage.envs, undefined)
  assert.ok(host.data().storage[`plans:${plan.id}`])
  await worker.deactivate()
})

test('runPlan of an env-create plan will not overwrite a locked record with its id', async () => {
  const { host, worker, deps } = await setup({ storage: { envs: [{ ...LOCKED, id: 'a' }] } })
  const plan = await savePlan(deps, CREATE)
  await assert.rejects(runPlan(deps, plan.id, 'w1'), code('env_locked'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

// --- upgrade plans: the freeze snapshot that "Undo last update" reads ---

const DEFAULT_PATH = '/home/u/.orca-marimo/envs/default'
const FREEZE_KEY = joinCommand(['uv', 'pip', 'freeze', '--no-config', '-p', DEFAULT_PATH])
const UPGRADE: Omit<CommandPlan, 'id'> = {
  title: 'Update marimo in default',
  commands: ["'uv' 'pip' 'install' 'marimo'"],
  warnings: [],
  envId: 'default',
  kind: 'upgrade'
}
const FREEZE = 'marimo==0.25.2\nnumpy==2.0.0\n'

test('runPlan of an upgrade plan runs uv pip freeze before it opens the terminal, then stores the snapshot', async () => {
  const log: string[] = []
  const { host, worker, deps } = await setup({
    commands: { [FREEZE_KEY]: { code: 0, stdout: FREEZE, stderr: 'Using Python 3.12\n' } },
    results: {
      'terminal.create': () => {
        log.push('terminal.create')
        return { terminalId: 't1' }
      }
    }
  })
  const run = deps.run.run
  deps.run.run = async (cmd, args, opts) => {
    log.push(joinCommand([cmd, ...args]))
    return run(cmd, args, opts)
  }
  const plan = await savePlan(deps, UPGRADE)
  assert.deepEqual(await runPlan(deps, plan.id, 'w1'), { terminalId: 't1' })
  assert.deepEqual(log, [FREEZE_KEY, 'terminal.create'])
  assert.equal(deps.cwds.get(FREEZE_KEY), '/home/u/.orca-marimo/empty', 'the freeze runs from the empty plugin folder')
  assert.deepEqual(host.data().storage['snapshot:default'], { at: 1_000_000, freeze: FREEZE })
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('runPlan of an upgrade plan whose terminal fails keeps the previous undo point and the plan', async () => {
  const { host, worker, deps } = await setup({
    storage: { 'snapshot:default': { at: 5, freeze: 'old==1\n' } },
    commands: { [FREEZE_KEY]: { code: 0, stdout: FREEZE, stderr: '' } },
    results: {
      'terminal.create': () => {
        throw hostError('action_failed', 'no terminal')
      }
    }
  })
  const plan = await savePlan(deps, UPGRADE)
  await assert.rejects(runPlan(deps, plan.id, 'w1'))
  assert.deepEqual(deps.ran, [FREEZE_KEY], 'the freeze still runs first')
  assert.deepEqual(host.data().storage['snapshot:default'], { at: 5, freeze: 'old==1\n' }, 'the older snapshot stays')
  assert.ok(host.data().storage[`plans:${plan.id}`], 'the plan is kept')
  await worker.deactivate()
})

test('runPlan of an upgrade plan writes the snapshot only once the terminal exists', async () => {
  let atTerminal: unknown = 'unset'
  let hostRef!: ReturnType<typeof mockHost>
  const { host, worker, deps } = await setup({
    storage: { 'snapshot:default': { at: 5, freeze: 'old==1\n' } },
    commands: { [FREEZE_KEY]: { code: 0, stdout: FREEZE, stderr: '' } },
    results: {
      'terminal.create': () => {
        atTerminal = hostRef.data().storage['snapshot:default']
        return { terminalId: 't1' }
      }
    }
  })
  hostRef = host
  await runPlan(deps, (await savePlan(deps, UPGRADE)).id, 'w1')
  assert.deepEqual(atTerminal, { at: 5, freeze: 'old==1\n' }, 'while the terminal opens the old snapshot is still there')
  assert.deepEqual(host.data().storage['snapshot:default'], {
    at: 1_000_000,
    freeze: FREEZE,
    previous: { at: 5, freeze: 'old==1\n' }
  })
  await worker.deactivate()
})

test('runPlan of an upgrade plan keeps the latest snapshot of the env and the one before it, no more', async () => {
  const { host, worker, deps } = await setup({
    storage: { 'snapshot:default': { at: 5, freeze: 'old==1\n', previous: { at: 1, freeze: 'older==1\n' } } },
    commands: { [FREEZE_KEY]: { code: 0, stdout: FREEZE, stderr: '' } }
  })
  await runPlan(deps, (await savePlan(deps, UPGRADE)).id, 'w1')
  assert.deepEqual(host.data().storage['snapshot:default'], {
    at: 1_000_000,
    freeze: FREEZE,
    previous: { at: 5, freeze: 'old==1\n' }
  })
  await worker.deactivate()
})

test('runPlan of an upgrade plan refuses to run when the freeze fails: no terminal, no snapshot, plan kept', async () => {
  const { host, worker, deps } = await setup({
    storage: { 'snapshot:default': { at: 5, freeze: 'old==1\n' } },
    commands: { [FREEZE_KEY]: { code: 2, stdout: '', stderr: 'Using Python 3.12\nerror: freeze exploded\n' } }
  })
  const plan = await savePlan(deps, UPGRADE)
  await assert.rejects(runPlan(deps, plan.id, 'w1'), (e) => code('pip_failed')(e) && String(e).includes('freeze exploded'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(host.data().storage['snapshot:default'], { at: 5, freeze: 'old==1\n' }, 'the older snapshot stays')
  assert.ok(host.data().storage[`plans:${plan.id}`], 'the plan is kept')
  await worker.deactivate()
})

test('runPlan of an upgrade plan with uv missing refuses to run too', async () => {
  const { host, worker, deps } = await setup()
  const plan = await savePlan(deps, UPGRADE)
  await assert.rejects(runPlan(deps, plan.id, 'w1'), code('pip_failed'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('runPlan of an upgrade plan on a locked env checks the lock before it runs anything', async () => {
  const { host, worker, deps } = await setup({ storage: { envs: [LOCKED] } })
  const plan = await savePlan(deps, { ...UPGRADE, envId: 'ex1' })
  await assert.rejects(runPlan(deps, plan.id, 'w1'), code('env_locked'))
  assert.deepEqual(deps.ran, [])
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('runPlan of any other plan takes no snapshot', async () => {
  const { host, worker, deps } = await setup()
  await runPlan(deps, (await savePlan(deps, { ...PLAN, envId: 'default' })).id, 'w1')
  assert.deepEqual(deps.ran, [])
  assert.equal(host.data().storage['snapshot:default'], undefined)
  await worker.deactivate()
})
