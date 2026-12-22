// "Open in": where a notebook is shown. `orca` (default) is an Orca browser tab; `system` writes a private
// redirect file and hands only its path to the system's opener, so the token is in no argv or terminal text.
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { textHash } from '../core/notebook'
import { NB } from '../core/test-fixtures'
import type { StoredRuntime } from '../protocol'
import { activateWith } from '../worker'
import type { Deps } from '../worker/deps'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import { loadOpenIn } from '../worker/runtime-manager'
import type { RunResult } from '../worker/runner'

const fixture = (name: string) => nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))
const MARIMO_LINES = (await fixture('marimo-headless-start.txt'))
  .replaceAll('2799', '2718')
  .replaceAll('spiketoken123', 'tok')
  .split('\n')
// The real ps capture, with the 2797 server started the way this plugin starts it.
const PS = (await fixture('ps.txt')).replace(
  '--port 2797 --no-token',
  '--port 2797 --token-password-file /home/u/.orca-marimo/run/2797.token'
)
const LSOF = await fixture('lsof.txt')

const RUN_DIR = '/home/u/.orca-marimo/run'
const QUIET = '/home/u/.orca-marimo/empty'
const URL_2718 = 'http://localhost:2718/?access_token=tok'
const PLAIN_2718 = 'http://localhost:2718/'
const DEFAULT_MARIMO = '/home/u/.orca-marimo/envs/default/bin/marimo'
const FILE_2718 = `${RUN_DIR}/2718.open.html`
const FILE_2797 = `${RUN_DIR}/2797.open.html`
const OPEN_2718 = joinCommand(['/usr/bin/open', FILE_2718])
const OPEN_2797 = joinCommand(['/usr/bin/open', FILE_2797])
const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || String(e).includes(c)

const OWNED: StoredRuntime = {
  port: 2797,
  notebook: '/w/a.py',
  terminalId: 't1',
  workspaceId: 'w1',
  tokenFile: `${RUN_DIR}/2797.token`,
  url: 'http://localhost:2797',
  startedAt: 400_000
}
const ws = { id: 'w1', kind: 'worktree', name: 'w', project: 'p', projectId: 'p1', path: '/w', branch: 'main', hostId: 'local' }

/** A deferred sleep: the 30 s wait before the redirect file is deleted ends when the test says so. */
function controlledSleep() {
  const waits: { ms: number; end: () => void }[] = []
  return {
    waits,
    sleep: (ms: number) => new Promise<void>((resolve) => waits.push({ ms, end: resolve }))
  }
}
const settle = () => new Promise<void>((r) => setTimeout(r, 0))

async function mount(
  opts: {
    storage?: Record<string, unknown>
    files?: Record<string, string>
    commands?: Record<string, RunResult>
    overrides?: Partial<Deps>
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: [ws], truncated: false },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] },
      'terminal.create': { terminalId: 't1' },
      'terminal.read': { lines: MARIMO_LINES, truncated: false },
      'terminal.close': { closed: true }
    },
    storage: { openIn: 'system', ...opts.storage } as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({
          orca,
          files: { '/w/a.py': NB, [DEFAULT_MARIMO]: '', [OWNED.tokenFile]: 'tok', ...opts.files },
          commands: {
            [OPEN_2718]: ok(),
            [OPEN_2797]: ok(),
            [PS_CMD]: ok(PS),
            [LSOF_CMD]: ok(LSOF),
            [joinCommand(['/orca/bin/orca', 'tab', 'create', '--url', URL_2718, '--worktree', 'path:/w', '--json'])]: ok('{}'),
            ...opts.commands
          },
          overrides: { sleep: () => new Promise<void>(() => {}), ...opts.overrides }
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

/** The system opener runs with the file in place: records what the file held at that moment. */
function recordingRun(get: () => ReturnType<typeof fakeDeps>, seen: { html?: string; mode?: number }): Deps['run'] {
  return {
    async run(cmd, args, o) {
      const d = get()
      const key = joinCommand([cmd, ...args])
      d.ran.push(key)
      d.cwds.set(key, o?.cwd)
      if (cmd === '/bin/ps') return ok(PS)
      if (cmd === '/usr/sbin/lsof') return ok(LSOF)
      if (cmd === '/usr/bin/open' || cmd === 'xdg-open') {
        seen.html = await d.fs.readText(args[0])
        seen.mode = d.modes.get(args[0])
      }
      return ok()
    }
  }
}

test('loadOpenIn: absent or unknown storage is orca; only "system" is system', async () => {
  for (const [value, want] of [[undefined, 'orca'], ['orca', 'orca'], ['system', 'system'], ['firefox', 'orca'], [3, 'orca']] as const) {
    const { worker, deps } = await mount({ storage: { openIn: value as never } })
    assert.equal(await loadOpenIn(deps), want, String(value))
    await worker.deactivate()
  }
})

test('system: notebook.open writes a 0600 redirect file with the URL, hands only its path to open, then deletes it', async () => {
  const seen: { html?: string; mode?: number } = {}
  const sleeper = controlledSleep()
  let made!: ReturnType<typeof fakeDeps>
  const { host, worker, deps } = await mount({
    overrides: { run: recordingRun(() => made, seen), sleep: sleeper.sleep }
  })
  made = deps
  // The marimo start loop sleeps between polls too; only the 30 s one matters here.
  const out = await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(out, { url: PLAIN_2718, port: 2718, warning: 'marimo-only' })

  assert.ok(seen.html!.includes(URL_2718), 'the file holds the URL')
  assert.ok(seen.html!.includes('http-equiv="refresh"'))
  assert.ok(seen.html!.includes('location.replace'))
  assert.equal(seen.mode, 0o600)
  assert.deepEqual(deps.ran, [OPEN_2718], 'only the opener ran: no orca tab create')
  assert.equal(deps.cwds.get(OPEN_2718), QUIET)
  assert.deepEqual(host.callsOf('terminal.create').length, 1, 'only the marimo terminal')
  for (const text of [...deps.ran, ...host.callsOf('terminal.create').map((c) => JSON.stringify(c))]) {
    assert.ok(!text.includes('access_token') && !text.includes('tok&'), `no token in: ${text}`)
  }
  assert.ok(!OPEN_2718.includes('tok'))

  // The file stays for ~30 s, then goes.
  assert.equal(await deps.fs.exists(FILE_2718), true)
  const cleanup = sleeper.waits.find((w) => w.ms === 30_000)
  assert.ok(cleanup, 'a 30 s wait was scheduled')
  cleanup.end()
  await settle()
  assert.equal(await deps.fs.exists(FILE_2718), false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('system: an old redirect file is replaced, not rewritten in a looser mode', async () => {
  const { worker, deps } = await mount({ files: { [FILE_2718]: 'old' } })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.ok((await deps.fs.readText(FILE_2718)).includes(URL_2718))
  assert.equal(deps.modes.get(FILE_2718), 0o600)
  await worker.deactivate()
})

test('system: on Linux the opener is xdg-open', async () => {
  const seen: { html?: string; mode?: number } = {}
  let made!: ReturnType<typeof fakeDeps>
  const { worker, deps } = await mount({ overrides: { platform: 'linux', run: recordingRun(() => made, seen) } })
  made = deps
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(deps.ran, [joinCommand(['xdg-open', FILE_2718])])
  await worker.deactivate()
})

test('activating the worker sweeps stale redirect files, never the token files, and a missing run dir is fine', async () => {
  const { worker, deps } = await mount({
    files: {
      [FILE_2718]: 'stale',
      [FILE_2797]: 'stale',
      [`${RUN_DIR}/2797.token`]: 'secret',
      [`${RUN_DIR}/notes.txt`]: 'keep'
    }
  })
  await settle()
  assert.equal(await deps.fs.exists(FILE_2718), false)
  assert.equal(await deps.fs.exists(FILE_2797), false)
  assert.equal(await deps.fs.readText(`${RUN_DIR}/2797.token`), 'secret')
  assert.equal(await deps.fs.readText(`${RUN_DIR}/notes.txt`), 'keep')
  await worker.deactivate()
  const bare = await mount() // no run dir at all: activation must not throw
  await settle()
  await bare.worker.deactivate()
})

test('system: another platform is unsupported_platform, and a fresh start launches nothing', async () => {
  const { host, worker, deps } = await mount({ overrides: { platform: 'win32' } })
  await assert.rejects(worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }), code('unsupported_platform'))
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran, [])
  assert.equal(await deps.fs.exists(`${RUN_DIR}/2718.token`), false)
  await worker.deactivate()
})

test('system: a failing opener is open_failed and leaves no redirect file', async () => {
  const { worker, deps } = await mount({ commands: { [OPEN_2718]: { code: 1, stdout: '', stderr: 'no browser' } } })
  await assert.rejects(worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }), code('open_failed'))
  assert.equal(await deps.fs.exists(FILE_2718), false)
  await worker.deactivate()
})

test('system: a URL for another port or host is refused before anything is written', async () => {
  const stray = { ...OWNED, url: 'http://localhost:9999?access_token=tok' }
  const { worker, deps } = await mount({ storage: { runtimes: { '2797': stray } } })
  await assert.rejects(worker.request('runtime.reopen', { port: 2797 }), code('open_failed'))
  assert.equal(await deps.fs.exists(FILE_2797), false)
  const other = { ...OWNED, url: 'http://evil.example:2797?access_token=tok' }
  const second = await mount({ storage: { runtimes: { '2797': other } } })
  await assert.rejects(second.worker.request('runtime.reopen', { port: 2797 }), code('open_failed'))
  assert.deepEqual(second.deps.ran.filter((k) => k.startsWith("'/usr/bin/open'")), [])
  await worker.deactivate()
  await second.worker.deactivate()
})

test('system: runtime.reopen shows the stored server through the redirect file', async () => {
  const { worker, deps } = await mount({ storage: { runtimes: { '2797': OWNED } } })
  assert.deepEqual(await worker.request('runtime.reopen', { port: 2797 }), { ok: true })
  assert.ok((await deps.fs.readText(FILE_2797)).includes(`${OWNED.url}?access_token=tok`))
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD, OPEN_2797])
  assert.ok(deps.ran.every((k) => !k.includes('access_token')))
  await worker.deactivate()
})

test('system: notebook.open reuses a running server and shows it through the redirect file', async () => {
  const { worker, deps, host } = await mount({ storage: { runtimes: { '2797': OWNED } } })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as { port: number }
  assert.equal(out.port, 2797)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD, OPEN_2797])
  await worker.deactivate()
})

test('system: notebook.openByText (the badge editor) honours it too', async () => {
  const { worker, deps } = await mount({ storage: { runtimes: { '2797': OWNED } } })
  const out = await worker.request('notebook.openByText', { hash: textHash(NB) })
  assert.deepEqual(out, { opened: '/w/a.py', skipped: 0, truncated: false })
  assert.deepEqual(deps.ran, [PS_CMD, LSOF_CMD, OPEN_2797])
  await worker.deactivate()
})

test('orca: the tab path is unchanged, by default and when storage says orca', async () => {
  for (const storage of [{ openIn: undefined }, { openIn: 'orca' }, { openIn: 'bogus' }]) {
    const { host, worker, deps } = await mount({ storage })
    await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
    assert.deepEqual(deps.ran, [joinCommand(['/orca/bin/orca', 'tab', 'create', '--url', URL_2718, '--worktree', 'path:/w', '--json'])])
    assert.equal(host.callsOf('terminal.create').length, 1)
    assert.equal(await deps.fs.exists(FILE_2718), false)
    await worker.deactivate()
  }
})

test('orca: without an orca binary the token still comes from its file in the terminal', async () => {
  const { host, worker } = await mount({ storage: { openIn: 'orca' }, overrides: { orcaBin: async () => null } })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  const [, tab] = host.callsOf('terminal.create') as { command: string }[]
  assert.ok(tab.command.includes('"$(cat '))
  assert.ok(!tab.command.includes('access_token=tok'))
  await worker.deactivate()
})

test('system: runtime.stop deletes the redirect file with the token file', async () => {
  const { worker, deps } = await mount({
    storage: { runtimes: { '2797': OWNED } },
    files: { [OWNED.tokenFile]: 'tok', [FILE_2797]: 'x' }
  })
  await worker.request('runtime.stop', { port: 2797 })
  assert.equal(await deps.fs.exists(FILE_2797), false)
  assert.equal(await deps.fs.exists(OWNED.tokenFile), false)
  await worker.deactivate()
})

test('system: runtimes.list deletes the redirect file of a record it drops', async () => {
  const stale = { ...OWNED, port: 2900, terminalId: 't9', tokenFile: `${RUN_DIR}/2900.token`, startedAt: 1 }
  const { worker, deps } = await mount({
    storage: { runtimes: { '2797': OWNED, '2900': stale } },
    files: { [OWNED.tokenFile]: 'tok', [stale.tokenFile]: 'tok' }
  })
  // Both redirect files are written after the start-up sweep, so only runtimes.list can remove 2900's.
  await settle()
  await deps.fs.writeText(`${RUN_DIR}/2900.open.html`, 'drop')
  await deps.fs.writeText(FILE_2797, 'keep')
  await worker.request('runtimes.list', {})
  assert.equal(await deps.fs.exists(`${RUN_DIR}/2900.open.html`), false)
  assert.equal(await deps.fs.exists(stale.tokenFile), false)
  assert.equal(await deps.fs.exists(FILE_2797), true, 'a live server keeps its file until its own timer')
  await worker.deactivate()
})

test('system: a second open of the same port is not deleted by the first one\'s timer', async () => {
  const sleeper = controlledSleep()
  const { worker, deps } = await mount({ storage: { runtimes: { '2797': OWNED } }, overrides: { sleep: sleeper.sleep } })
  await worker.request('runtime.reopen', { port: 2797 })
  await worker.request('runtime.reopen', { port: 2797 })
  const [first, second] = sleeper.waits.filter((w) => w.ms === 30_000)
  first.end()
  await settle()
  assert.equal(await deps.fs.exists(FILE_2797), true, 'the newer file survives the older timer')
  second.end()
  await settle()
  assert.equal(await deps.fs.exists(FILE_2797), false)
  await worker.deactivate()
})
