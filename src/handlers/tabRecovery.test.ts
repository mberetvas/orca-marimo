// A tab that stays on the token URL (stuck loading) is recovered ~10 s after it opened: a new tab on the plain
// server URL, then the old tab closed. Defensive only: marimo answers the token URL with a redirect at once.
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { NB } from '../core/test-fixtures'
import { activateWith } from '../worker'
import type { Deps } from '../worker/deps'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const fixture = await nodeFs.readText(
  fileURLToPath(new URL('../../test/fixtures/marimo-headless-start.txt', import.meta.url))
)
const MARIMO_LINES = fixture.replaceAll('2799', '2718').replaceAll('spiketoken123', 'tok').split('\n')
const TOKEN_URL = 'http://127.0.0.1:2718/?access_token=tok'
const PLAIN_URL = 'http://127.0.0.1:2718/'
const DEFAULT_MARIMO = '/home/u/.orca-marimo/envs/default/bin/marimo'
const BIN = '/orca/bin/orca'
const RECOVERY_MS = 10_000

const created = (id: string | null): RunResult => ({
  code: 0,
  stdout: JSON.stringify(id === null ? { ok: true } : { id: 'r1', ok: true, result: { browserPageId: id } }),
  stderr: ''
})
const shown = (url: string, loaded: boolean, loadError: string | null = null): RunResult => ({
  code: 0,
  stdout: JSON.stringify({ ok: true, result: { tab: { browserPageId: 'pg1', url, loaded, loadError } } }),
  stderr: ''
})
const closed: RunResult = { code: 0, stdout: '{"ok":true}', stderr: '' }

const create = (url: string, selector = 'path:/w') =>
  joinCommand([BIN, 'tab', 'create', '--url', url, '--worktree', selector, '--json'])
const show = (id = 'pg1') => joinCommand([BIN, 'tab', 'show', '--page', id, '--json'])
const close = (id = 'pg1') => joinCommand([BIN, 'tab', 'close', '--page', id, '--json'])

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

/** The recovery's 10 s wait ends when the test says so; every other wait is never-ending. */
function controlledSleep() {
  const waits: { ms: number; end: () => void }[] = []
  return {
    waits,
    sleep: (ms: number) => new Promise<void>((resolve) => waits.push({ ms, end: resolve })),
    /** Ends the recovery wait and lets the promise chain behind it run to its end. */
    async fire() {
      const wait = waits.find((w) => w.ms === RECOVERY_MS)
      assert.ok(wait, 'the recovery wait was started')
      wait.end()
      for (let i = 0; i < 10; i++) await new Promise<void>((r) => setTimeout(r, 0))
    }
  }
}

async function mount(
  opts: {
    commands?: Record<string, RunResult>
    workspaces?: unknown[]
    storage?: Record<string, unknown>
    overrides?: Partial<Deps>
  } = {}
) {
  const sleeper = controlledSleep()
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: opts.workspaces ?? [ws()], truncated: false },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] },
      'terminal.create': { terminalId: 't1' },
      'terminal.read': { lines: MARIMO_LINES, truncated: false },
      'terminal.close': { closed: true }
    },
    storage: opts.storage as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({
          orca,
          files: { '/w/a.py': NB, [DEFAULT_MARIMO]: '', '/home/u/.orca-marimo/run/2718.token': 'tok' },
          commands: opts.commands,
          overrides: { sleep: sleeper.sleep, ...opts.overrides }
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps, sleeper }
}

const open = (worker: Awaited<ReturnType<typeof mount>>['worker']) =>
  worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })

test('recovery: the open answers at once and the check waits 10 s after the tab was created', async () => {
  const { worker, deps, sleeper } = await mount({ commands: { [create(TOKEN_URL)]: created('pg1') } })
  const out = (await open(worker)) as { url: string }
  assert.equal(out.url, PLAIN_URL)
  assert.deepEqual(deps.ran, [create(TOKEN_URL)], 'no tab show before the wait is over')
  assert.ok(sleeper.waits.some((w) => w.ms === RECOVERY_MS))
  await worker.deactivate()
})

test('recovery: a tab still on the token URL and not loaded is replaced by one on the plain URL, then closed', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL)]: created('pg2'),
      [close()]: closed
    }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran, [create(TOKEN_URL), show(), create(PLAIN_URL), close()])
  await worker.deactivate()
})

test('recovery: a stuck tab with a load error is recovered too', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false, 'ERR_TIMED_OUT'),
      [create(PLAIN_URL)]: created('pg2'),
      [close()]: closed
    }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran.slice(-2), [create(PLAIN_URL), close()])
  await worker.deactivate()
})

test('recovery: a tab that loaded is left alone', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: { [create(TOKEN_URL)]: created('pg1'), [show()]: shown(TOKEN_URL, true) }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran, [create(TOKEN_URL), show()])
  await worker.deactivate()
})

test('recovery: a tab that moved on to the plain URL is left alone, even while it still loads', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: { [create(TOKEN_URL)]: created('pg1'), [show()]: shown(PLAIN_URL, false) }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran, [create(TOKEN_URL), show()])
  await worker.deactivate()
})

test('recovery: when tab show fails (the tab is gone, Orca is down) nothing else runs and nothing throws', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: { code: 1, stdout: '', stderr: 'browser_tab_not_found' }
    }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran, [create(TOKEN_URL), show()])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('recovery: an answer that is not the expected JSON is a failed check', async () => {
  for (const stdout of ['not json', '{"ok":true}', '{"result":{"tab":{}}}']) {
    const { worker, deps, sleeper } = await mount({
      commands: { [create(TOKEN_URL)]: created('pg1'), [show()]: { code: 0, stdout, stderr: '' } }
    })
    await open(worker)
    await sleeper.fire()
    assert.deepEqual(deps.ran, [create(TOKEN_URL), show()], stdout)
    await worker.deactivate()
  }
})

test('recovery: no page id in the create answer means no check at all', async () => {
  const { worker, deps, sleeper } = await mount({ commands: { [create(TOKEN_URL)]: created(null) } })
  await open(worker)
  assert.ok(!sleeper.waits.some((w) => w.ms === RECOVERY_MS))
  assert.deepEqual(deps.ran, [create(TOKEN_URL)])
  await worker.deactivate()
})

test('recovery: the old tab is kept when the new one could not be created', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL)]: { code: 1, stdout: '', stderr: 'boom' }
    }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran, [create(TOKEN_URL), show(), create(PLAIN_URL)])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('recovery: a failing close is ignored', async () => {
  const { worker, deps, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL)]: created('pg2'),
      [close()]: { code: 1, stdout: '', stderr: 'gone' }
    }
  })
  await open(worker)
  await sleeper.fire()
  assert.deepEqual(deps.ran.slice(-2), [create(PLAIN_URL), close()])
  await worker.deactivate()
})

test('recovery: a folder workspace that fell back to active recovers in active', async () => {
  const folder = ws({ id: 'f1', kind: 'folder', path: '/w' })
  const { worker, deps, sleeper } = await mount({
    workspaces: [folder],
    commands: {
      [create(TOKEN_URL, 'folder:f1')]: { code: 1, stdout: '', stderr: 'no such workspace' },
      [create(TOKEN_URL, 'active')]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL, 'active')]: created('pg2'),
      [close()]: closed
    }
  })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'f1' })
  await sleeper.fire()
  assert.deepEqual(deps.ran.slice(-3), [show(), create(PLAIN_URL, 'active'), close()])
  await worker.deactivate()
})

test('recovery: reopening a stored server uses the same check', async () => {
  const stored = {
    port: 2718,
    notebook: '/w/a.py',
    terminalId: 't0',
    workspaceId: 'w1',
    tokenFile: '/home/u/.orca-marimo/run/2718.token',
    url: TOKEN_URL,
    startedAt: 900_000
  }
  const ps = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
  const lsof = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
  const { worker, deps, sleeper } = await mount({
    storage: { runtimes: { '2718': stored } },
    commands: {
      [ps]: { code: 0, stdout: `  100 ${DEFAULT_MARIMO} edit --headless --port 2718 --token-password-file ${stored.tokenFile} /w/a.py\n`, stderr: '' },
      [lsof]: { code: 0, stdout: 'p100\nf9\nn127.0.0.1:2718\n', stderr: '' },
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL)]: created('pg2'),
      [close()]: closed
    }
  })
  await worker.request('runtime.reopen', { port: 2718 })
  await sleeper.fire()
  assert.deepEqual(deps.ran.slice(-4), [create(TOKEN_URL), show(), create(PLAIN_URL), close()])
  await worker.deactivate()
})

test('recovery: the system browser and the terminal fallback never start a check', async () => {
  const system = await mount({
    storage: { openIn: 'system' },
    commands: { [joinCommand(['/usr/bin/open', '/home/u/.orca-marimo/run/2718.open.html'])]: closed }
  })
  await open(system.worker)
  assert.ok(!system.sleeper.waits.some((w) => w.ms === RECOVERY_MS))
  await system.worker.deactivate()

  const fallback = await mount({ overrides: { orcaBin: async () => null } })
  await open(fallback.worker)
  assert.ok(!fallback.sleeper.waits.some((w) => w.ms === RECOVERY_MS))
  assert.deepEqual(fallback.deps.ran, [])
  await fallback.worker.deactivate()
})

test('log: one line per open step, with the port, mode, selector kind and page id, and no token', async () => {
  const { worker, sleeper } = await mount({
    commands: {
      [create(TOKEN_URL)]: created('pg1'),
      [show()]: shown(TOKEN_URL, false),
      [create(PLAIN_URL)]: created('pg2'),
      [close()]: closed
    }
  })
  await open(worker)
  assert.equal(worker.logs.length, 1)
  assert.ok(worker.logs[0].includes('port=2718'), worker.logs[0])
  assert.ok(worker.logs[0].includes('mode=orca'), worker.logs[0])
  assert.ok(worker.logs[0].includes('workspace=path'), worker.logs[0])
  assert.ok(worker.logs[0].includes('tab=pg1'), worker.logs[0])
  await sleeper.fire()
  assert.equal(worker.logs.length, 2)
  assert.ok(worker.logs[1].includes('tab=pg1') && worker.logs[1].includes('recovery=taken'), worker.logs[1])
  for (const line of worker.logs) assert.ok(!line.includes('tok') && !line.includes('access_token'), line)
  await worker.deactivate()
})

test('log: recovery not needed, a failed check and a failed recovery are each one line without the token', async () => {
  const cases: [string, Record<string, RunResult>, string][] = [
    ['not-needed', { [show()]: shown(TOKEN_URL, true) }, 'recovery=no'],
    ['failed check', { [show()]: { code: 1, stdout: '', stderr: `no tab at ${TOKEN_URL}` } }, 'recovery=check-failed'],
    [
      'failed recovery',
      { [show()]: shown(TOKEN_URL, false), [create(PLAIN_URL)]: { code: 1, stdout: '', stderr: `bad ${TOKEN_URL}` } },
      'recovery=failed'
    ]
  ]
  for (const [name, extra, expected] of cases) {
    const { worker, sleeper } = await mount({ commands: { [create(TOKEN_URL)]: created('pg1'), ...extra } })
    await open(worker)
    await sleeper.fire()
    assert.equal(worker.logs.length, 2, name)
    assert.ok(worker.logs[1].includes(expected), `${name}: ${worker.logs[1]}`)
    for (const line of worker.logs) assert.ok(!line.includes('tok') && !line.includes('access_token'), `${name}: ${line}`)
    await worker.deactivate()
  }
})

test('log: the system browser and the terminal fallback log their step too', async () => {
  const system = await mount({
    storage: { openIn: 'system' },
    commands: { [joinCommand(['/usr/bin/open', '/home/u/.orca-marimo/run/2718.open.html'])]: closed }
  })
  await open(system.worker)
  assert.equal(system.worker.logs.length, 1)
  assert.ok(system.worker.logs[0].includes('port=2718') && system.worker.logs[0].includes('mode=system'), system.worker.logs[0])
  assert.ok(!system.worker.logs[0].includes('tok'))
  await system.worker.deactivate()

  const fallback = await mount({ overrides: { orcaBin: async () => null } })
  await open(fallback.worker)
  assert.equal(fallback.worker.logs.length, 1)
  assert.ok(fallback.worker.logs[0].includes('mode=orca') && fallback.worker.logs[0].includes('tab=none'), fallback.worker.logs[0])
  assert.ok(!fallback.worker.logs[0].includes('tok'))
  await fallback.worker.deactivate()
})
