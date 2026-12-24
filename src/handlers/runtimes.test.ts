import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import type { RuntimeRow, StoredRuntime } from '../protocol'
import { activateWith } from '../worker'
import type { Deps } from '../worker/deps'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const fixture = (name: string) => nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))
// The real ps capture, with the 2797 server started the way this plugin starts it (its token file in argv).
const PS = (await fixture('ps.txt')).replace(
  '--port 2797 --no-token',
  '--port 2797 --token-password-file /home/u/.orca-marimo/run/2797.token'
)
const LSOF = await fixture('lsof.txt')

const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || String(e).includes(c)

// The fixture's server on port 2797 stands for the one this plugin started; 2798 is foreign.
const RUN_DIR = '/home/u/.orca-marimo/run'
const OWNED: StoredRuntime = {
  port: 2797,
  notebook: '/w/a.py',
  terminalId: 't1',
  workspaceId: 'w1',
  tokenFile: `${RUN_DIR}/2797.token`,
  url: 'http://localhost:2797',
  startedAt: 400_000 // fakeDeps.now() is 1_000_000
}
const STALE: StoredRuntime = { ...OWNED, port: 2900, terminalId: 't9', tokenFile: `${RUN_DIR}/2900.token`, startedAt: 1 }
const ws = { id: 'w1', kind: 'worktree', name: 'w', project: 'p', projectId: 'p1', path: '/w', branch: 'main', hostId: 'local' }
const tabCommand = (selector: string, url = `${OWNED.url}?access_token=tok`) =>
  joinCommand(['/orca/bin/orca', 'tab', 'create', '--url', url, '--worktree', selector, '--json'])

async function mount(
  opts: {
    storage?: Record<string, unknown>
    commands?: Record<string, RunResult>
    results?: Record<string, unknown>
    overrides?: Partial<Deps>
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws], truncated: false },
      'terminal.close': { closed: true },
      ...opts.results
    },
    storage: (opts.storage ?? { runtimes: { '2797': OWNED } }) as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({
          orca,
          files: { [OWNED.tokenFile]: 'tok', [STALE.tokenFile]: 'tok' },
          commands: { [PS_CMD]: ok(PS), [LSOF_CMD]: ok(LSOF), [tabCommand('path:/w')]: ok('{"ok":true}'), ...opts.commands },
          overrides: opts.overrides
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}
const stored = (host: ReturnType<typeof mockHost>) => host.data().storage.runtimes as Record<string, unknown> | undefined
const writes = (host: ReturnType<typeof mockHost>) => host.calls.filter((c) => c.method.startsWith('storage.') && c.method !== 'storage.get')

test('runtimes.list: the stored live server is owned, the other live one is foreign, and nothing is written back', async () => {
  const { host, worker, deps } = await mount()
  const { rows } = (await worker.request('runtimes.list', {})) as { rows: RuntimeRow[] }
  assert.deepEqual(
    rows.map((r) => [r.port, r.pid, r.owned, r.url, r.state, r.notebook]),
    [
      [2797, 81450, true, OWNED.url, 'running', '/w/a.py'],
      [2798, 81451, false, null, 'running', '/tmp/nb/t8/b.py']
    ]
  )
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD])
  assert.deepEqual(writes(host), [], 'an unchanged record list is not written')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runtimes.list: a server whose kernels listen on five more ports is one owned row, not six', async () => {
  const kernels = [57842, 57843, 57844, 57845, 57846].map((p) => `f9\nn127.0.0.1:${p}`).join('\n')
  const { worker } = await mount({
    commands: { [LSOF_CMD]: ok(LSOF.replace('p81450\nf9\nn127.0.0.1:2797', `p81450\nf9\nn127.0.0.1:2797\n${kernels}`)) }
  })
  const { rows } = (await worker.request('runtimes.list', {})) as { rows: RuntimeRow[] }
  assert.deepEqual(rows.map((r) => [r.port, r.pid, r.owned]), [[2797, 81450, true], [2798, 81451, false]])
  await worker.deactivate()
})

test('runtimes.list forgets a stored server that is gone and writes the kept ones back', async () => {
  const { host, worker } = await mount({ storage: { runtimes: { '2797': OWNED, '2900': STALE } } })
  const { rows } = (await worker.request('runtimes.list', {})) as { rows: RuntimeRow[] }
  assert.deepEqual(rows.map((r) => r.port), [2797, 2798])
  assert.deepEqual(stored(host), { '2797': OWNED })
  await worker.deactivate()
})

test('runtimes.list shows a fresh stored server that is not listening yet as starting', async () => {
  const fresh = { ...OWNED, port: 2900, startedAt: 990_000 }
  const { host, worker } = await mount({ storage: { runtimes: { '2900': fresh } } })
  const { rows } = (await worker.request('runtimes.list', {})) as { rows: RuntimeRow[] }
  assert.deepEqual(rows.find((r) => r.port === 2900)?.state, 'starting')
  assert.deepEqual(stored(host), { '2900': fresh })
  await worker.deactivate()
})

test('runtimes.list with no listening servers and no records is an empty list', async () => {
  const { worker } = await mount({
    storage: {},
    commands: { [PS_CMD]: ok('    1 /sbin/launchd\n'), [LSOF_CMD]: { code: 1, stdout: '', stderr: '' } }
  })
  assert.deepEqual(await worker.request('runtimes.list', {}), { rows: [] })
  await worker.deactivate()
})

test('runtimes.list fails, and forgets nothing, when ps or lsof cannot run', async () => {
  for (const broken of [PS_CMD, LSOF_CMD]) {
    const { host, worker } = await mount({
      storage: { runtimes: { '2797': OWNED, '2900': STALE } },
      commands: { [broken]: { code: 127, stdout: '', stderr: 'command not found' } }
    })
    await assert.rejects(worker.request('runtimes.list', {}), /list|command not found/)
    assert.deepEqual(Object.keys(stored(host)!), ['2797', '2900'])
    await worker.deactivate()
  }
})

test('runtimes.list keeps a record saved while it was scanning', async () => {
  // notebook.open saves its runtime while ps runs: dropping the stale record must not undo that.
  const late = { ...OWNED, port: 2801, notebook: '/w/late.py', startedAt: 999_999 }
  let deps: ReturnType<typeof fakeDeps> | undefined
  const run: Deps['run'] = {
    async run(cmd) {
      if (cmd === '/bin/ps') {
        await deps!.orca.storage.set('runtimes', { '2797': OWNED, '2900': STALE, '2801': late } as never)
        return ok(PS)
      }
      return ok(LSOF)
    }
  }
  const { host, worker, deps: made } = await mount({ storage: { runtimes: { '2797': OWNED, '2900': STALE } }, overrides: { run } })
  deps = made
  await worker.request('runtimes.list', {})
  assert.deepEqual(Object.keys(stored(host)!).sort(), ['2797', '2801'])
  await worker.deactivate()
})

test('runtime.stop closes the terminal, deletes the token file and the record, and keeps the others', async () => {
  const { host, worker, deps } = await mount({ storage: { runtimes: { '2797': OWNED, '2900': STALE } } })
  assert.deepEqual(await worker.request('runtime.stop', { port: 2797 }), { ok: true })
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 't1' }])
  assert.equal(await deps.fs.exists(OWNED.tokenFile), false)
  assert.equal(await deps.fs.exists(STALE.tokenFile), true)
  assert.deepEqual(Object.keys(stored(host)!), ['2900'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runtime.stop still cleans up when the terminal is already closed and the server exits with it', async () => {
  let open = true
  const run: Deps['run'] = { run: async () => ok(open ? PS : '    1 /sbin/launchd\n') }
  const { host, worker, deps } = await mount({
    overrides: { run },
    results: {
      'terminal.close': () => {
        open = false
        throw hostError('action_failed', 'terminal not found')
      }
    }
  })
  assert.deepEqual(await worker.request('runtime.stop', { port: 2797 }), { ok: true })
  assert.equal(await deps.fs.exists(OWNED.tokenFile), false)
  assert.deepEqual(stored(host), {})
  await worker.deactivate()
})

test('runtime.stop leaves a token file outside the run folder alone', async () => {
  const outside = { ...OWNED, tokenFile: '/home/u/important.txt' }
  const { host, worker, deps } = await mount({ storage: { runtimes: { '2797': outside } } })
  await deps.fs.writeText('/home/u/important.txt', 'x')
  await worker.request('runtime.stop', { port: 2797 })
  assert.equal(await deps.fs.exists('/home/u/important.txt'), true)
  assert.deepEqual(stored(host), {})
  await worker.deactivate()
})

const notOwned = (port: number) => (e: unknown) =>
  code('not_owned')(e) && (e as Error).message === `The marimo on port ${port} was not started by this plugin.`

test('runtime.stop on a foreign or unknown port is not_owned and closes nothing', async () => {
  const { host, worker, deps } = await mount()
  for (const port of [2798, 4000]) {
    await assert.rejects(worker.request('runtime.stop', { port }), notOwned(port))
  }
  assert.deepEqual(host.callsOf('terminal.close'), [])
  assert.deepEqual(Object.keys(stored(host)!), ['2797'])
  assert.equal(await deps.fs.exists(OWNED.tokenFile), true)
  await worker.deactivate()
})

test('runtime.reopen opens the stored url, with the token from its file, in a tab of the stored workspace', async () => {
  const { worker, deps } = await mount()
  assert.deepEqual(await worker.request('runtime.reopen', { port: 2797 }), { ok: true })
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD, tabCommand('path:/w')])
  await worker.deactivate()
})

test('runtime.reopen of a vanished workspace falls back to the active one', async () => {
  const { worker, deps } = await mount({
    results: { 'workspace.list': { workspaces: [], truncated: false } },
    commands: { [tabCommand('active')]: ok('{"ok":true}') }
  })
  await worker.request('runtime.reopen', { port: 2797 })
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD, tabCommand('active')])
  await worker.deactivate()
})

test('runtime.reopen on a foreign port is not_owned and runs nothing', async () => {
  const { host, worker, deps } = await mount()
  await assert.rejects(worker.request('runtime.reopen', { port: 2798 }), notOwned(2798))
  assert.deepEqual(deps.ran, [])
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('runtime.reopen reports a failing tab command as tab_failed', async () => {
  const { worker } = await mount({ commands: { [tabCommand('path:/w')]: { code: 1, stdout: '', stderr: 'no browser' } } })
  await assert.rejects(worker.request('runtime.reopen', { port: 2797 }), code('tab_failed'))
  await worker.deactivate()
})

test('runtimes.list: a stored port now held by a server without its token file is foreign, and the record is dropped', async () => {
  const { host, worker } = await mount({ commands: { [PS_CMD]: ok(PS.replace(`--token-password-file ${OWNED.tokenFile}`, '--no-token')) } })
  const { rows } = (await worker.request('runtimes.list', {})) as { rows: RuntimeRow[] }
  assert.deepEqual(rows.find((r) => r.port === 2797)?.owned, false)
  assert.deepEqual(stored(host), {})
  await worker.deactivate()
})

test('runtimes.list deletes the token file of a server that is gone', async () => {
  const { worker, deps } = await mount({ storage: { runtimes: { '2797': OWNED, '2900': STALE } } })
  await worker.request('runtimes.list', {})
  assert.equal(await deps.fs.exists(STALE.tokenFile), false)
  assert.equal(await deps.fs.exists(OWNED.tokenFile), true)
  await worker.deactivate()
})

test('runtimes.list leaves a dropped record\'s token file outside the run folder alone', async () => {
  const outside = { ...STALE, tokenFile: '/home/u/important.txt' }
  const { worker, deps } = await mount({ storage: { runtimes: { '2900': outside } } })
  await deps.fs.writeText('/home/u/important.txt', 'x')
  await worker.request('runtimes.list', {})
  assert.equal(await deps.fs.exists('/home/u/important.txt'), true)
  await worker.deactivate()
})

test('runtime.reopen with no live server holding the token file is not_owned: no tab, record dropped', async () => {
  const { host, worker, deps } = await mount({ commands: { [PS_CMD]: ok('    1 /sbin/launchd\n') } })
  await assert.rejects(
    worker.request('runtime.reopen', { port: 2797 }),
    (e: unknown) => code('not_owned')(e) && (e as Error).message === 'The marimo on port 2797 is no longer running. Open the notebook again.'
  )
  assert.ok(!deps.ran.some((c) => c.includes("'tab' 'create'")), 'no orca tab create')
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(stored(host), {})
  await worker.deactivate()
})

test('runtime.stop: a refused terminal.close while the server still runs rejects and keeps the record and token', async () => {
  const { host, worker, deps } = await mount({
    results: {
      'terminal.close': () => {
        throw hostError('action_failed', 'not allowed')
      }
    }
  })
  await assert.rejects(
    worker.request('runtime.stop', { port: 2797 }),
    (e: unknown) => /Could not stop marimo on port 2797: .*not allowed.*Close its terminal yourself\./.test((e as Error).message)
  )
  assert.deepEqual(Object.keys(stored(host)!), ['2797'])
  assert.equal(await deps.fs.exists(OWNED.tokenFile), true)
  await worker.deactivate()
})

test('runtime.stop leaves the terminal alone when marimo has exited, and cleans up', async () => {
  const { host, worker, deps } = await mount({ commands: { [PS_CMD]: ok('    1 /sbin/launchd\n  9 /usr/bin/vim notes.txt\n') } })
  assert.deepEqual(await worker.request('runtime.stop', { port: 2797 }), { ok: true })
  assert.deepEqual(host.callsOf('terminal.close'), [])
  assert.equal(await deps.fs.exists(OWNED.tokenFile), false)
  assert.deepEqual(stored(host), {})
  await worker.deactivate()
})

test('runtime.stop closes the terminal of a server that is still starting, without asking lsof', async () => {
  const starting = `  7 /e/bin/marimo edit --port 2797 --token-password-file ${OWNED.tokenFile} /w/a.py\n`
  const { host, worker, deps } = await mount({
    commands: { [PS_CMD]: ok(starting), [LSOF_CMD]: { code: 127, stdout: '', stderr: 'command not found' } }
  })
  await worker.request('runtime.stop', { port: 2797 })
  assert.deepEqual(host.callsOf('terminal.close'), [{ terminalId: 't1' }])
  assert.deepEqual(deps.ran, [PS_CMD])
  await worker.deactivate()
})

test('runtime.stop closes and forgets nothing when ps cannot run', async () => {
  const { host, worker, deps } = await mount({ commands: { [PS_CMD]: { code: 127, stdout: '', stderr: 'command not found' } } })
  await assert.rejects(
    worker.request('runtime.stop', { port: 2797 }),
    /Could not stop marimo on port 2797: Could not list processes: command not found\. Close its terminal yourself\./
  )
  assert.deepEqual(host.callsOf('terminal.close'), [])
  assert.deepEqual(Object.keys(stored(host)!), ['2797'])
  assert.equal(await deps.fs.exists(OWNED.tokenFile), true)
  await worker.deactivate()
})

// --- pair with agent ---

const PAIR_HELP = joinCommand(['/home/u/.orca-marimo/envs/default/bin/marimo', 'pair', 'execute', '--help'])

test('runtime.pair launches the agent in the server workspace; the prompt has the token file, never the token', async () => {
  const { host, worker } = await mount({
    storage: { runtimes: { '2797': { ...OWNED, envId: 'default' } } },
    commands: { [PAIR_HELP]: ok('Pair with a live marimo notebook.') },
    results: { 'agent.launch': { terminalId: 't7' } }
  })
  assert.deepEqual(await worker.request('runtime.pair', { port: 2797, agent: 'codex' }), { terminalId: 't7' })
  const [call] = host.callsOf('agent.launch') as { workspaceId: string; agent: string; prompt: string }[]
  assert.deepEqual([call.workspaceId, call.agent], ['w1', 'codex'])
  assert.ok(call.prompt.includes(`--url '${OWNED.url}' --token-file '${OWNED.tokenFile}'`))
  assert.ok(call.prompt.includes('"/w/a.py"'))
  assert.ok(!call.prompt.includes('access_token') && !call.prompt.includes('\n'))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('runtime.pair refuses a marimo without pair, a foreign server, and an unknown agent', async () => {
  const own = { ...OWNED, envId: 'default' }
  const old = await mount({ storage: { runtimes: { '2797': own } } })
  await assert.rejects(old.worker.request('runtime.pair', { port: 2797, agent: 'claude' }), code('pair_unavailable'))
  await assert.rejects(old.worker.request('runtime.pair', { port: 2798, agent: 'claude' }), code('not_owned'))
  await assert.rejects(old.worker.request('runtime.pair', { port: 2797, agent: 'sh' as never }), code('pair_unavailable'))
  assert.deepEqual(old.host.callsOf('agent.launch'), [])
  await old.worker.deactivate()
})

test('runtime.pair refuses a notebook or env path with a control character: the prompt is typed too', async () => {
  const bad = { id: 'existing:x', name: 'x', path: '/p\u0003/.venv', kind: 'existing', allowChanges: false }
  const help = joinCommand([`${bad.path}/bin/marimo`, 'pair', 'execute', '--help'])
  for (const over of [{ envId: bad.id }, { envId: 'default', notebook: '/w/a\u0015.py' }]) {
    const { host, worker } = await mount({
      storage: { runtimes: { '2797': { ...OWNED, ...over } }, envs: [bad] },
      commands: { [help]: ok('help'), [PAIR_HELP]: ok('help') },
      results: { 'agent.launch': { terminalId: 't7' } }
    })
    await assert.rejects(worker.request('runtime.pair', { port: 2797, agent: 'codex' }), code('pair_unavailable'))
    assert.deepEqual(host.callsOf('agent.launch'), [])
    await worker.deactivate()
  }
})
