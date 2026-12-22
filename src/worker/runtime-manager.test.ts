// Direct unit tests for the runtime-manager seam: single-pass preflight, ownership reconciliation,
// secret-file lifecycle (`.token` + `.open.html`), and per-Deps redirect timer isolation.
import type { OrcaWorkerApi } from 'orca/worker'
import { createServer } from 'node:net'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { NB } from '../core/test-fixtures'
import type { StoredRuntime } from '../protocol'
import { activateWith } from '../worker'
import { isPortFree, type Deps } from './deps'
import { fakeDeps } from './fake-deps'
import type { RunResult } from './runner'
import {
  isEnvInUse,
  listRuntimes,
  loadOpenIn,
  openNotebook,
  prepareLaunch,
  reopenRuntime,
  resolveNotebookEnv,
  startNotebook,
  stopRuntime,
  sweepOpenFiles
} from './runtime-manager'

const RUN_DIR = '/home/u/.orca-marimo/run'
const DEFAULT_MARIMO = '/home/u/.orca-marimo/envs/default/bin/marimo'
const TOKEN_2718 = `${RUN_DIR}/2718.token`
const OPEN_2718 = `${RUN_DIR}/2718.open.html`
const URL_2718 = 'http://127.0.0.1:2718/?access_token=tok'
const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const TAB_2718 = joinCommand(['/orca/bin/orca', 'tab', 'create', '--url', URL_2718, '--worktree', 'path:/w', '--json'])
const SYS_OPEN_2718 = joinCommand(['/usr/bin/open', OPEN_2718])

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const code = (expected: string) => (e: unknown) =>
  (e as { code?: string }).code === expected || String(e).includes(expected)
const settle = () => new Promise<void>((r) => setTimeout(r, 0))

const ws = {
  id: 'w1',
  kind: 'worktree' as const,
  name: 'w',
  project: 'proj',
  projectId: 'p1',
  path: '/w',
  branch: 'main',
  hostId: 'local'
}

const storedRuntime = (over: Partial<StoredRuntime> = {}): StoredRuntime => ({
  port: 2718,
  notebook: '/w/a.py',
  terminalId: 't1',
  workspaceId: 'w1',
  tokenFile: TOKEN_2718,
  url: URL_2718,
  startedAt: 400_000,
  envId: 'default',
  ...over
})

async function setup(
  opts: {
    storage?: Record<string, unknown>
    files?: Record<string, string>
    commands?: Record<string, RunResult>
    overrides?: Partial<Deps>
    lines?: string[]
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws], truncated: false },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] },
      'terminal.create': { terminalId: 't1' },
      'terminal.read': { lines: opts.lines ?? ['  URL: http://localhost:2718?access_token=tok'], truncated: false },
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
          files: { '/w/a.py': NB, [DEFAULT_MARIMO]: '', ...opts.files },
          commands: { [TAB_2718]: ok('{"ok":true}'), [SYS_OPEN_2718]: ok(), ...opts.commands },
          overrides: opts.overrides
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

test('prepareLaunch validates once and startNotebook consumes PreparedLaunch without re-checking bin/marimo', async () => {
  const { worker, deps } = await setup()
  let marimoChecks = 0
  const realExists = deps.fs.exists
  deps.fs.exists = async (p) => {
    if (p === DEFAULT_MARIMO) marimoChecks++
    return realExists(p)
  }

  const resolved = await resolveNotebookEnv(deps, '/w/a.py', 'w1')
  const prepared = await prepareLaunch(deps, resolved)
  assert.equal(marimoChecks, 1)

  const started = await startNotebook(deps, '/w/a.py', prepared)
  assert.equal(started.port, 2718)
  assert.equal(marimoChecks, 1, 'startNotebook does not re-run preflight')
  assert.equal(deps.modes.get(TOKEN_2718), 0o600)
  assert.equal(deps.modes.get(RUN_DIR), 0o700)
  await worker.deactivate()
})

test('prepareLaunch refuses unsupported_platform early when openIn is system on win32', async () => {
  const { worker, deps } = await setup({
    storage: { openIn: 'system' },
    overrides: { platform: 'win32' }
  })
  const resolved = await resolveNotebookEnv(deps, '/w/a.py', 'w1')
  await assert.rejects(prepareLaunch(deps, resolved), code('unsupported_platform'))
  assert.equal(await deps.fs.exists(TOKEN_2718), false)
  await worker.deactivate()
})

test('secret-file lifecycle: stopRuntime and listRuntimes remove token + redirect files inside runDir only', async () => {
  const own = storedRuntime()
  const outside = storedRuntime({ port: 2719, tokenFile: '/home/u/keep.txt', startedAt: 1 })
  const { worker, deps } = await setup({
    storage: { runtimes: { '2718': own, '2719': outside } },
    files: { [TOKEN_2718]: 'tok', '/home/u/keep.txt': 'precious' },
    commands: {
      [PS_CMD]: ok(`  100 ${DEFAULT_MARIMO} edit --port 2718 --token-password-file ${TOKEN_2718} /w/a.py\n`),
      [LSOF_CMD]: ok('p100\nf9\nn127.0.0.1:2718\n')
    }
  })
  await settle()
  await deps.fs.writeText(OPEN_2718, 'html')
  await deps.fs.writeText(`${RUN_DIR}/2719.open.html`, 'html')

  // listRuntimes drops stale 2719 (removing its redirect file but keeping /home/u/keep.txt outside runDir).
  const { rows } = await listRuntimes(deps)
  assert.deepEqual(rows.map((r) => [r.port, r.owned]), [[2718, true]])
  assert.equal(await deps.fs.exists('/home/u/keep.txt'), true)
  assert.equal(await deps.fs.exists(`${RUN_DIR}/2719.open.html`), false)
  assert.equal(await deps.fs.exists(OPEN_2718), true)

  // stopRuntime removes both 2718's token file and redirect file.
  await stopRuntime(deps, 2718)
  assert.equal(await deps.fs.exists(TOKEN_2718), false)
  assert.equal(await deps.fs.exists(OPEN_2718), false)
  await worker.deactivate()
})

test('ownership invariant: reopenRuntime and isEnvInUse require matching port and tokenFile', async () => {
  const foreignPs = `  100 ${DEFAULT_MARIMO} edit --port 2718 --token-password-file ${RUN_DIR}/other.token /w/a.py\n`
  const lsof = 'p100\nf9\nn127.0.0.1:2718\n'
  const { envId: _omit, ...legacyRuntime } = storedRuntime({ startedAt: 1 })
  const { worker, deps } = await setup({
    storage: { runtimes: { '2718': legacyRuntime } },
    files: { [TOKEN_2718]: 'tok' },
    commands: { [PS_CMD]: ok(foreignPs), [LSOF_CMD]: ok(lsof) }
  })

  // Wrong tokenFile means not owned: env is not in use, and reopenRuntime rejects + drops the stale record.
  assert.equal(await isEnvInUse(deps, { id: 'default', path: '/home/u/.orca-marimo/envs/default' }), false)
  await assert.rejects(reopenRuntime(deps, 2718), code('not_owned'))
  assert.equal(await deps.fs.exists(TOKEN_2718), false)
  await worker.deactivate()
})

test('redirect cleanup timers are isolated per Deps instance and sweepOpenFiles only removes .open.html', async () => {
  const waitsA: { ms: number; end: () => void }[] = []
  const waitsB: { ms: number; end: () => void }[] = []
  const a = await setup({
    storage: { openIn: 'system' },
    overrides: { sleep: (ms) => new Promise<void>((r) => waitsA.push({ ms, end: r })) }
  })
  const b = await setup({
    storage: { openIn: 'system' },
    overrides: { sleep: (ms) => new Promise<void>((r) => waitsB.push({ ms, end: r })) }
  })

  assert.equal(await loadOpenIn(a.deps), 'system')
  await openNotebook(a.deps, '/w/a.py', 'w1')
  await openNotebook(b.deps, '/w/a.py', 'w1')
  assert.equal(await a.deps.fs.exists(OPEN_2718), true)
  assert.equal(await b.deps.fs.exists(OPEN_2718), true)

  // Firing A's 30 s timer removes A's redirect file without disturbing B's.
  waitsA.find((w) => w.ms === 30_000)!.end()
  await settle()
  assert.equal(await a.deps.fs.exists(OPEN_2718), false)
  assert.equal(await b.deps.fs.exists(OPEN_2718), true)

  // sweepOpenFiles removes B's redirect file but leaves B's token file intact.
  await sweepOpenFiles(b.deps)
  assert.equal(await b.deps.fs.exists(OPEN_2718), false)
  assert.equal(await b.deps.fs.exists(TOKEN_2718), true)

  await a.worker.deactivate()
  await b.worker.deactivate()
})

test('isPortFree: a port held on any loopback or wildcard address is busy, and the probe leaves no listener', async () => {
  /** A listener on `host:port`, or null when it cannot listen there. */
  const hold = (port: number, host: string) =>
    new Promise<ReturnType<typeof createServer> | null>((resolve) => {
      const server = createServer()
      server.once('error', () => resolve(null))
      server.listen({ port, host, ipv6Only: host.includes(':') }, () => resolve(server))
    })
  let port = 47_318
  while (!(await isPortFree(port))) port++

  for (const host of ['127.0.0.1', '::1', '0.0.0.0', '::']) {
    // Also proves the earlier probes closed their listeners.
    const server = await hold(port, host)
    if (server === null) {
      assert.ok(host.includes(':'), `could not listen on ${host}`)
      continue
    }
    assert.equal(await isPortFree(port), false, host)
    await new Promise<void>((r) => server.close(r))
    assert.equal(await isPortFree(port), true, host)
  }
})

test('isPortFree: a missing address family is not a busy port; any other listen error is', async () => {
  const without = (code: string) => async (_port: number, host: string) => (host.includes(':') ? code : null)
  for (const code of ['EADDRNOTAVAIL', 'EAFNOSUPPORT']) assert.equal(await isPortFree(2718, without(code)), true, code)
  for (const code of ['EADDRINUSE', 'EACCES']) assert.equal(await isPortFree(2718, without(code)), false, code)
})
