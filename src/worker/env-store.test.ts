import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import type { CommandPlan, EnvRecord, StoredRuntime } from '../protocol'
import { activateWith } from '../worker'
import {
  assertForgettable,
  assertRemovable,
  assertUnlockedStoredEnv,
  captureSnapshot,
  defaultEnvRecord,
  envRoot,
  folderRemovable,
  forgetEnvState,
  knownEnv,
  listEnvs,
  loadSnapshot,
  modifiableEnv,
  finishEnvPlan,
  prepareEnvForPlan,
  readableEnv,
  saveSnapshot,
  upsertEnv,
  writeUndoFile
} from './env-store'
import { fakeDeps } from './fake-deps'
import type { RunResult } from './runner'

const ROOT = '/home/u/.orca-marimo/envs'
const SNAPSHOT_DIR = '/home/u/.orca-marimo/snapshots'
const DATA: EnvRecord = { id: 'data', name: 'data', path: `${ROOT}/data`, kind: 'plugin', allowChanges: false }
const LOCKED: EnvRecord = { id: 'ex1', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
const UNLOCKED: EnvRecord = { ...LOCKED, allowChanges: true }

const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c

async function setup(
  opts: {
    storage?: Record<string, unknown>
    settings?: Record<string, string>
    files?: Record<string, string>
    links?: Record<string, string>
    commands?: Record<string, RunResult>
  } = {}
) {
  const host = mockHost({
    storage: opts.storage as never,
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
            files: opts.files,
            links: opts.links,
            commands: opts.commands
          }))
        )
    } as any,
    { host }
  )
  return { host, worker, deps }
}

test('defaultEnvRecord and listEnvs place virtual default first under envRoot and reject relative envRoot', async () => {
  assert.deepEqual(defaultEnvRecord('/custom/envs'), {
    id: 'default',
    name: 'default',
    path: '/custom/envs/default',
    kind: 'plugin',
    allowChanges: false
  })

  const { worker, deps } = await setup({
    settings: { envRoot: '~/my-envs/' },
    storage: { envs: [DATA] }
  })
  assert.equal(await envRoot(deps), '/home/u/my-envs')
  const envs = await listEnvs(deps)
  assert.deepEqual(envs.map((e) => [e.id, e.path]), [
    ['default', '/home/u/my-envs/default'],
    ['data', DATA.path]
  ])
  await worker.deactivate()

  const bad = await setup({ settings: { envRoot: 'relative/envs' } })
  await assert.rejects(envRoot(bad.deps), code('invalid_path'))
  await bad.worker.deactivate()
})

test('access guards: knownEnv, readableEnv, modifiableEnv, and assertUnlockedStoredEnv enforce missing/python/lock invariants', async () => {
  const { worker, deps } = await setup({
    storage: { envs: [DATA, LOCKED] },
    files: { [`${DATA.path}/bin/python`]: '', [`${LOCKED.path}/bin/python`]: '' }
  })

  // knownEnv finds virtual default and stored envs, rejects unknown
  assert.equal((await knownEnv(deps, 'default')).id, 'default')
  assert.equal((await knownEnv(deps, 'ex1')).id, 'ex1')
  await assert.rejects(knownEnv(deps, 'nope'), code('env_missing'))

  // readableEnv requires bin/python on disk (virtual default without python fails; locked env with python passes)
  await assert.rejects(readableEnv(deps, 'default'), code('env_missing'))
  assert.equal((await readableEnv(deps, 'ex1')).id, 'ex1')
  assert.equal((await readableEnv(deps, 'data')).id, 'data')

  // modifiableEnv allows plugin env, refuses locked existing env, allows unlocked existing env
  assert.equal((await modifiableEnv(deps, 'data')).id, 'data')
  await assert.rejects(modifiableEnv(deps, 'ex1'), code('env_locked'))
  await upsertEnv(deps, UNLOCKED)
  assert.equal((await modifiableEnv(deps, 'ex1')).id, 'ex1')

  // assertUnlockedStoredEnv returns null if absent, record if unlocked/plugin, throws env_locked if locked
  assert.equal(await assertUnlockedStoredEnv(deps, 'fresh'), null)
  assert.equal((await assertUnlockedStoredEnv(deps, 'data'))?.id, 'data')
  assert.equal((await assertUnlockedStoredEnv(deps, 'ex1'))?.id, 'ex1')
  await upsertEnv(deps, LOCKED)
  await assert.rejects(assertUnlockedStoredEnv(deps, 'ex1'), code('env_locked'))

  await worker.deactivate()
})

test('undo snapshot lifecycle: capture -> save -> load -> writeUndoFile -> forgetEnvState cleans only own undo files', async () => {
  const freezeKey = joinCommand(['uv', 'pip', 'freeze', '--no-config', '-p', DATA.path])
  const sibling: EnvRecord = { id: 'data-2', name: 'data-2', path: `${ROOT}/data-2`, kind: 'plugin', allowChanges: false }
  const { host, worker, deps } = await setup({
    storage: {
      envs: [DATA, sibling],
      projectEnvs: { p1: 'data', p2: 'data-2' }
    },
    files: {
      [`${SNAPSHOT_DIR}/data-2-999.txt`]: 'keep==1.0\n',
      [`${SNAPSHOT_DIR}/data-old.txt`]: 'not-digits\n'
    },
    commands: {
      [freezeKey]: ok('marimo==0.25.2\npolars==1.0.0\n')
    }
  })

  // No snapshot yet
  assert.equal(await loadSnapshot(deps, 'data'), null)
  await assert.rejects(writeUndoFile(deps, DATA), code('no_snapshot'))

  // Capture, save, load, and materialize undo file
  const captured = await captureSnapshot(deps, 'data')
  assert.deepEqual(captured, { envId: 'data', snapshot: { at: 1_000_000, freeze: 'marimo==0.25.2\npolars==1.0.0\n' } })
  await saveSnapshot(deps, captured.envId, captured.snapshot)
  assert.deepEqual(await loadSnapshot(deps, 'data'), captured.snapshot)

  const { file, snapshot } = await writeUndoFile(deps, DATA)
  assert.equal(file, `${SNAPSHOT_DIR}/data-1000000.txt`)
  assert.deepEqual(snapshot, captured.snapshot)
  assert.equal(await deps.fs.readText(file, 1024), 'marimo==0.25.2\npolars==1.0.0\n')
  assert.equal(deps.modes.get(SNAPSHOT_DIR), 0o700)
  assert.equal(deps.modes.get(file), 0o600)

  // Forget clears record, project choice, snapshot storage, and only data-<digits>.txt
  await forgetEnvState(deps, 'data')
  assert.equal(await loadSnapshot(deps, 'data'), null)
  assert.deepEqual(host.data().storage.envs, [sibling])
  assert.deepEqual(host.data().storage.projectEnvs, { p2: 'data-2' })
  assert.equal(await deps.fs.exists(file), false)
  assert.equal(await deps.fs.exists(`${SNAPSHOT_DIR}/data-2-999.txt`), true, 'prefix-sharing env keeps its undo file')
  assert.equal(await deps.fs.exists(`${SNAPSHOT_DIR}/data-old.txt`), true, 'non-digit suffix is untouched')

  await worker.deactivate()
})

test('captureSnapshot rejects env_missing and pip_failed when uv pip freeze fails', async () => {
  const freezeKey = joinCommand(['uv', 'pip', 'freeze', '--no-config', '-p', DATA.path])
  const { worker, deps } = await setup({
    storage: { envs: [DATA] },
    commands: { [freezeKey]: { code: 2, stdout: '', stderr: 'freeze failed\n' } }
  })
  await assert.rejects(captureSnapshot(deps, undefined), code('env_missing'))
  await assert.rejects(captureSnapshot(deps, 'missing'), code('env_missing'))
  await assert.rejects(captureSnapshot(deps, 'data'), code('pip_failed'))
  await worker.deactivate()
})

test('removal and forget invariants: folderRemovable, assertRemovable, and assertForgettable', async () => {
  const stranded: EnvRecord = { id: 'gone', name: 'gone', path: `${ROOT}/gone`, kind: 'plugin', allowChanges: false }
  const linkEnv: EnvRecord = { id: 'lnk', name: 'lnk', path: `${ROOT}/lnk`, kind: 'plugin', allowChanges: false }
  const token = '/home/u/.orca-marimo/run/2718.token'
  const liveRuntime: StoredRuntime = {
    port: 2718,
    notebook: '/w/a.py',
    terminalId: 't9',
    workspaceId: 'w1',
    tokenFile: token,
    url: 'http://localhost:2718?access_token=x',
    startedAt: 1,
    envId: 'data'
  }

  const { worker, deps } = await setup({
    storage: { envs: [DATA, LOCKED, stranded, linkEnv] },
    files: {
      [`${DATA.path}/pyvenv.cfg`]: 'home = /usr',
      '/outside/venv/pyvenv.cfg': 'home = /usr'
    },
    links: { [`${ROOT}/lnk`]: '/outside/venv' }
  })

  assert.equal(await folderRemovable(deps, DATA), true)
  assert.equal(await folderRemovable(deps, LOCKED), false)
  assert.equal(await folderRemovable(deps, stranded), false)
  assert.equal(await folderRemovable(deps, linkEnv), false)

  // assertRemovable checks ownership, plannedPath, safe folder, and stored existence
  assert.equal((await assertRemovable(deps, 'data', DATA.path)).id, 'data')
  await assert.rejects(assertRemovable(deps, 'data', `${ROOT}/moved`), code('invalid_path'))
  await assert.rejects(assertRemovable(deps, 'ex1'), code('not_owned'))
  await assert.rejects(assertRemovable(deps, 'lnk'), code('invalid_path'))
  await assert.rejects(assertRemovable(deps, 'default'), code('env_missing'))

  // assertForgettable allows existing and stranded plugin envs, refuses removable plugin env
  assert.equal((await assertForgettable(deps, 'ex1')).id, 'ex1')
  assert.equal((await assertForgettable(deps, 'gone')).id, 'gone')
  await assert.rejects(assertForgettable(deps, 'data'), code('not_owned'))

  await worker.deactivate()

  // Live runtime blocks both remove and forget
  const inUse = await setup({
    storage: { envs: [DATA, LOCKED], runtimes: { '2718': liveRuntime } },
    files: { [`${DATA.path}/pyvenv.cfg`]: '' },
    commands: {
      [PS_CMD]: ok(`  4242 ${DATA.path}/bin/marimo edit --port 2718 --token-password-file ${token} /w/a.py\n`),
      [LSOF_CMD]: ok('p4242\nf5\nn127.0.0.1:2718\n')
    }
  })
  await assert.rejects(assertRemovable(inUse.deps, 'data'), code('env_in_use'))
  await inUse.worker.deactivate()
})

test('prepareEnvForPlan validates before commit and applies state changes only on commit()', async () => {
  const freezeKey = joinCommand(['uv', 'pip', 'freeze', '--no-config', '-p', DATA.path])
  const { host, worker, deps } = await setup({
    storage: { envs: [DATA] },
    files: { [`${DATA.path}/pyvenv.cfg`]: '' },
    commands: { [freezeKey]: ok('marimo==0.25.2\n') }
  })

  // Upgrade plan: captures snapshot before commit, stores it only on commit()
  const upgradePlan: CommandPlan = {
    id: 'p1',
    title: 'Upgrade',
    commands: ["'uv' 'pip' 'install' 'marimo'"],
    warnings: [],
    envId: 'data',
    kind: 'upgrade'
  }
  const upCommit = await prepareEnvForPlan(deps, upgradePlan)
  assert.equal(await loadSnapshot(deps, 'data'), null, 'not saved before commit')
  await upCommit.commit()
  assert.deepEqual(await loadSnapshot(deps, 'data'), { at: 1_000_000, freeze: 'marimo==0.25.2\n' })

  // Remove plan: validates before commit; the state goes when the plan has finished and the folder is gone
  const removePlan: CommandPlan = {
    id: 'p2',
    title: 'Remove',
    commands: [`rm -rf -- '${DATA.path}'`],
    warnings: [],
    envId: 'data',
    record: DATA,
    kind: 'remove-env'
  }
  const rmCommit = await prepareEnvForPlan(deps, removePlan)
  await rmCommit.commit()
  await finishEnvPlan(deps, removePlan, false)
  assert.deepEqual(host.data().storage.envs, [DATA], 'a failed rm keeps the record')
  await deps.fs.remove(DATA.path)
  await finishEnvPlan(deps, removePlan, true)
  assert.deepEqual(host.data().storage.envs, [])
  assert.equal(await loadSnapshot(deps, 'data'), null)

  await worker.deactivate()
})

test('prepareEnvForPlan re-checks an env-create: a folder that appeared is refused, unless the record owns it', async () => {
  const create: CommandPlan = {
    id: 'p1',
    title: 'Create',
    commands: [],
    warnings: [],
    record: DATA,
    kind: 'env-create'
  }
  const stranger = await setup({ files: { [`${DATA.path}/pyvenv.cfg`]: '' } })
  await assert.rejects(prepareEnvForPlan(stranger.deps, create), code('exists'))
  await stranger.worker.deactivate()

  const own = await setup({ storage: { envs: [DATA] }, files: { [`${DATA.path}/pyvenv.cfg`]: '' } })
  await prepareEnvForPlan(own.deps, create)
  await own.worker.deactivate()
})

test('committing an env-create plan drops the undo snapshot and undo files, and keeps project choices', async () => {
  const old = `${SNAPSHOT_DIR}/data-5.txt`
  const other = `${SNAPSHOT_DIR}/data-2-5.txt`
  const { host, worker, deps } = await setup({
    storage: { envs: [DATA], projectEnvs: { p1: 'data' }, 'snapshot:data': { at: 5, freeze: 'old==1\n' } },
    files: { [`${DATA.path}/pyvenv.cfg`]: '', [old]: 'old==1\n', [other]: 'keep==1\n' }
  })
  const prepared = await prepareEnvForPlan(deps, {
    id: 'p1',
    title: 'Create',
    commands: [],
    warnings: [],
    record: DATA,
    kind: 'env-create'
  })
  assert.notEqual(await loadSnapshot(deps, 'data'), null, 'kept until the terminal opened')
  await prepared.commit()
  assert.equal(await loadSnapshot(deps, 'data'), null)
  assert.equal(await deps.fs.exists(old), false)
  assert.equal(await deps.fs.exists(other), true)
  assert.deepEqual(host.data().storage.envs, [DATA])
  assert.deepEqual(host.data().storage.projectEnvs, { p1: 'data' })
  await worker.deactivate()
})

const DATA_FREEZE = joinCommand(['uv', 'pip', 'freeze', '--no-config', '-p', DATA.path])
const BEFORE_A = 'marimo==0.25.2\npolars==1.0.0\n'
const AFTER_A = 'marimo==0.26.0\npolars==1.0.0\n'
const AFTER_B = 'marimo==0.26.0\npolars==1.2.0\n'

/** An env whose freeze the test changes, with upgrades and undos run through `prepareEnvForPlan`. */
async function undoEnv(storage: Record<string, unknown> = {}) {
  const commands = { [DATA_FREEZE]: ok(BEFORE_A) }
  const s = await setup({ storage: { envs: [DATA], ...storage }, files: { [`${DATA.path}/pyvenv.cfg`]: '' }, commands })
  let clock = 100
  s.deps.now = () => ++clock
  const run = async (extra: Partial<CommandPlan> & Pick<CommandPlan, 'kind'>, succeeds: boolean) => {
    const plan = { id: 'p', title: 't', commands: [], warnings: [], envId: 'data', ...extra }
    await (await prepareEnvForPlan(s.deps, plan)).commit()
    await finishEnvPlan(s.deps, plan, succeeds)
  }
  return {
    ...s,
    /** Confirms an upgrade, then leaves the env at `after` (unchanged when the command failed). */
    async upgrade(after?: string) {
      await run({ kind: 'upgrade' }, after !== undefined)
      if (after !== undefined) commands[DATA_FREEZE] = ok(after)
    },
    set(freeze: string) {
      commands[DATA_FREEZE] = ok(freeze)
    },
    /** Plans an undo, returns the text it would install; with `after`, runs it too. */
    async undo(after?: string) {
      const { file, drops } = await writeUndoFile(s.deps, DATA)
      const text = await s.deps.fs.readText(file)
      if (after !== undefined) {
        await run({ kind: 'undo', ...(drops === undefined ? {} : { undoDrops: drops }) }, true)
        commands[DATA_FREEZE] = ok(after)
      }
      return text
    }
  }
}

test('undo after one successful upgrade goes back before it, and stays there', async () => {
  const e = await undoEnv()
  await e.upgrade(AFTER_A)
  assert.equal(await e.undo(BEFORE_A), BEFORE_A)
  assert.equal(await e.undo(), BEFORE_A, 'a second Undo has nothing further back: the same versions again')
  await e.worker.deactivate()
})

test('a failed upgrade, or a pin of the installed version, does not cost the previous undo point', async () => {
  const e = await undoEnv()
  await e.upgrade(AFTER_A)
  await e.upgrade()
  assert.equal(await e.undo(), BEFORE_A)
  await e.upgrade()
  await e.upgrade()
  assert.equal(await e.undo(), BEFORE_A, 'repeated failures keep it too')
  // A package added between two failures changes the freeze but no version.
  e.set(`${AFTER_A}requests==2.0.0\n`)
  await e.upgrade()
  assert.equal(await e.undo(), BEFORE_A)
  await e.worker.deactivate()
})

test('undo after two upgrades goes back one step; a second Undo goes back one more, never forward', async () => {
  const e = await undoEnv()
  await e.upgrade(AFTER_A)
  await e.upgrade(AFTER_B)
  assert.equal(await e.undo(AFTER_A), AFTER_A)
  assert.equal(await e.undo(BEFORE_A), BEFORE_A)
  assert.equal(await e.undo(), BEFORE_A, 'the undone upgrades are not offered again')
  await e.worker.deactivate()
})

test('planning an undo without running it drops nothing', async () => {
  const e = await undoEnv()
  await e.upgrade(AFTER_A)
  await e.upgrade()
  await e.undo()
  e.set(AFTER_B)
  assert.equal(await e.undo(), AFTER_A, 'the newer snapshot is still there')
  await e.worker.deactivate()
})

test('undo falls back to the newest snapshot when the env cannot be frozen', async () => {
  const e = await undoEnv({ 'snapshot:data': { at: 2, freeze: AFTER_A, previous: { at: 1, freeze: BEFORE_A } } })
  e.deps.run.run = async () => ({ code: 2, stdout: '', stderr: 'broken\n' })
  assert.equal(await e.undo(), AFTER_A)
  await e.worker.deactivate()
})

test('the old single-snapshot shape is still read, and forgetting the env removes both snapshots and their files', async () => {
  const e = await undoEnv({ 'snapshot:data': { at: 7, freeze: BEFORE_A } })
  assert.deepEqual(await loadSnapshot(e.deps, 'data'), { at: 7, freeze: BEFORE_A })
  e.set(AFTER_A)
  await e.upgrade(AFTER_B)
  await e.undo()
  e.set(AFTER_A)
  assert.equal(await e.undo(), BEFORE_A)
  await forgetEnvState(e.deps, 'data')
  assert.equal(e.host.data().storage['snapshot:data'], undefined)
  assert.deepEqual(await e.deps.fs.listDir(SNAPSHOT_DIR), [])
  await assert.rejects(writeUndoFile(e.deps, DATA), code('no_snapshot'))
  await e.worker.deactivate()
})
