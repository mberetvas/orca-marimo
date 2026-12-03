import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { buildLaunchCommand } from '../core/launch'
import { joinCommand } from '../core/shell'
import { NB } from '../core/test-fixtures'
import type { EnvRecord } from '../protocol'
import { activateWith } from '../worker'
import type { Deps } from '../worker/deps'
import { fakeDeps } from '../worker/fake-deps'
import { nodeFs } from '../worker/fs'
import type { RunResult } from '../worker/runner'

const fixture = await nodeFs.readText(
  fileURLToPath(new URL('../../test/fixtures/marimo-headless-start.txt', import.meta.url))
)
// The real marimo output, moved to the port and token the fake deps hand out.
const MARIMO_LINES = fixture.replaceAll('2799', '2718').replaceAll('spiketoken123', 'tok').split('\n')
const URL_2718 = 'http://localhost:2718/?access_token=tok'
const DEFAULT_MARIMO = '/home/u/.orca-marimo/envs/default/bin/marimo'
const TOKEN_FILE = '/home/u/.orca-marimo/run/2718.token'
const INLINE = `# /// script\n# dependencies = ["numpy"]\n# ///\n${NB}`
const ok: RunResult = { code: 0, stdout: '{"ok":true}', stderr: '' }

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
const tabCommand = (bin: string, selector: string, url = URL_2718) =>
  joinCommand([bin, 'tab', 'create', '--url', url, '--worktree', selector, '--json'])
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c || String(e).includes(c)

async function mount(
  opts: {
    workspaces?: unknown[]
    lines?: string[]
    readContext?: unknown
    files?: Record<string, string>
    storage?: Record<string, unknown>
    commands?: Record<string, RunResult>
    overrides?: Partial<Deps>
    /** False leaves every env without a `bin/marimo`. */
    marimo?: boolean
  } = {}
) {
  const host = mockHost({
    results: {
      'workspace.list': { workspaces: opts.workspaces ?? [ws()], truncated: false },
      'workspace.readContext':
        opts.readContext === undefined
          ? { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] }
          : opts.readContext,
      'terminal.create': { terminalId: 't1' },
      'terminal.read': { lines: opts.lines ?? MARIMO_LINES, truncated: false }
    },
    storage: opts.storage as never
  })
  let deps!: ReturnType<typeof fakeDeps>
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) => {
        deps = fakeDeps({
          orca,
          files: {
            '/w/a.py': NB,
            ...(opts.marimo === false ? {} : { [DEFAULT_MARIMO]: '', '/p/.venv/bin/marimo': '' }),
            ...opts.files
          },
          commands: { [tabCommand('/orca/bin/orca', 'path:/w')]: ok, ...opts.commands },
          overrides: opts.overrides
        })
        activateWith(orca, deps)
      }
    } as any,
    { host }
  )
  return { host, worker, deps }
}

const runtimes = (host: ReturnType<typeof mockHost>) =>
  host.data().storage.runtimes as Record<string, unknown> | undefined

test('notebook.open starts marimo in a terminal, stores the runtime and opens the tab', async () => {
  const { host, worker, deps } = await mount()
  const out = await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(out, { url: URL_2718, port: 2718, warning: 'marimo-only' })

  assert.deepEqual(host.callsOf('terminal.create'), [
    {
      workspaceId: 'w1',
      title: 'marimo: a.py',
      command: buildLaunchCommand({
        marimo: DEFAULT_MARIMO,
        mode: 'env',
        port: 2718,
        tokenFile: TOKEN_FILE,
        notebook: '/w/a.py'
      })
    }
  ])
  assert.deepEqual(runtimes(host), {
    '2718': {
      port: 2718,
      notebook: '/w/a.py',
      terminalId: 't1',
      workspaceId: 'w1',
      tokenFile: TOKEN_FILE,
      url: URL_2718,
      startedAt: 1_000_000,
      envId: 'default'
    }
  })
  // The token is a secret: private file in a private folder.
  assert.equal(await deps.fs.readText(TOKEN_FILE), 'tok')
  assert.equal(deps.modes.get(TOKEN_FILE), 0o600)
  assert.equal(deps.modes.get('/home/u/.orca-marimo/run'), 0o700)
  // One tab command, through the resolved orca binary, and nothing else.
  assert.equal(deps.ran.length, 1)
  assert.ok(deps.ran[0].startsWith("'/orca/bin/orca' 'tab' 'create'"))
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const PS_CMD = joinCommand(['/bin/ps', '-axo', 'pid=,args='])
const LSOF_CMD = joinCommand(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
const RECORD = {
  port: 2718,
  notebook: '/w/a.py',
  terminalId: 't0',
  workspaceId: 'w1',
  tokenFile: TOKEN_FILE,
  url: URL_2718,
  startedAt: 900_000
}
/** The server of `RECORD` as ps and lsof show it, with a kernel socket next to it. */
const RUNNING = {
  [PS_CMD]: { code: 0, stdout: `  100 ${DEFAULT_MARIMO} edit --headless --port 2718 --token-password-file ${TOKEN_FILE} /w/a.py\n`, stderr: '' },
  [LSOF_CMD]: { code: 0, stdout: 'p100\nf9\nn127.0.0.1:2718\nf10\nn127.0.0.1:57842\n', stderr: '' }
}

// A fresh start while 2718 is held by a record: marimo gets port 2719.
const ON_2719 = {
  lines: MARIMO_LINES.map((l) => l.replaceAll('2718', '2719')),
  tab: { [tabCommand('/orca/bin/orca', 'path:/w', 'http://localhost:2719/?access_token=tok')]: ok }
}

test('open twice: the second open reuses the running server, one terminal.create and one tab per open', async () => {
  const { host, worker, deps } = await mount({ commands: RUNNING })
  const first = await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  // The first start stored a record; the fake server of RUNNING now stands for it.
  const second = await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(second, first)
  assert.equal(host.callsOf('terminal.create').length, 1)
  assert.equal(deps.ran.filter((k) => k.startsWith("'/orca/bin/orca' 'tab' 'create'")).length, 2)
  assert.deepEqual(Object.keys(runtimes(host)!), ['2718'])
  await worker.deactivate()
})

test('open reuses a running server of the same notebook: no terminal, no token file, the stored url in a tab', async () => {
  const { host, worker, deps } = await mount({ storage: { runtimes: { '2718': RECORD } }, commands: RUNNING, files: { [TOKEN_FILE]: 'tok' } })
  const out = await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(out, { url: URL_2718, port: 2718, warning: 'marimo-only' })
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.deepEqual(deps.ran.slice(-1), [tabCommand('/orca/bin/orca', 'path:/w')])
  assert.deepEqual(Object.keys(runtimes(host)!), ['2718'])
  await worker.deactivate()
})

test('open starts a fresh server when the stored one is gone, or runs a different notebook', async () => {
  const gone = await mount({ storage: { runtimes: { '2718': RECORD } }, commands: { [PS_CMD]: { code: 0, stdout: '    1 /sbin/launchd\n', stderr: '' }, [LSOF_CMD]: { code: 1, stdout: '', stderr: '' }, ...ON_2719.tab }, lines: ON_2719.lines })
  const out = (await gone.worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as { port: number }
  assert.equal(out.port, 2719)
  assert.equal(gone.host.callsOf('terminal.create').length, 1)
  await gone.worker.deactivate()

  const other = await mount({ storage: { runtimes: { '2718': { ...RECORD, notebook: '/w/b.py' } } }, commands: { ...RUNNING, ...ON_2719.tab }, lines: ON_2719.lines, files: { [TOKEN_FILE]: 'tok' } })
  assert.equal(other.host.callsOf('terminal.create').length, 0)
  await other.worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.equal(other.host.callsOf('terminal.create').length, 1)
  await other.worker.deactivate()
})

test('open starts fresh when the running server on the stored port does not carry the stored token file', async () => {
  const foreign = { [PS_CMD]: { code: 0, stdout: `  100 ${DEFAULT_MARIMO} edit --port 2718 --no-token /w/a.py\n`, stderr: '' }, [LSOF_CMD]: RUNNING[LSOF_CMD] }
  const { host, worker } = await mount({ storage: { runtimes: { '2718': RECORD } }, commands: { ...foreign, ...ON_2719.tab }, lines: ON_2719.lines })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as { port: number }
  assert.equal(out.port, 2719)
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('a notebook with inline deps launches in a sandbox with no warning', async () => {
  const { host, worker } = await mount({ files: { '/w/a.py': INLINE } })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as {
    warning: string | null
  }
  assert.equal(out.warning, null)
  const [call] = host.callsOf('terminal.create') as { command: string }[]
  assert.ok(call.command.includes("'--sandbox' 'uv'"))
  assert.ok(!call.command.includes('--no-sandbox'))
  await worker.deactivate()
})

test("the notebook's own workspace decides the project env", async () => {
  const env: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
  const { host, worker } = await mount({
    storage: { envs: [env], projectEnvs: { p1: 'existing:ab' } }
  })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as {
    warning: string | null
  }
  assert.equal(out.warning, null)
  const [call] = host.callsOf('terminal.create') as { command: string }[]
  assert.ok(call.command.startsWith("'/p/.venv/bin/marimo' 'edit'"))
  await worker.deactivate()
})

test('a path inside a workspace opens there even when no workspace id is given', async () => {
  const { host, worker } = await mount({
    workspaces: [ws({ id: 'other', path: '/other' }), ws()],
    readContext: { workspaceId: 'other', branch: 'x', displayName: 'o', terminals: [] }
  })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: null })
  assert.equal((host.callsOf('terminal.create')[0] as { workspaceId: string }).workspaceId, 'w1')
  await worker.deactivate()
})

test('a library notebook (no workspace) opens in the focused workspace', async () => {
  const { host, worker, deps } = await mount({ files: { '/lib/x.py': NB } })
  await worker.request('notebook.open', { path: '/lib/x.py', workspaceId: null })
  assert.equal((host.callsOf('terminal.create')[0] as { workspaceId: string }).workspaceId, 'w1')
  assert.deepEqual(
    (runtimes(host) as Record<string, { workspaceId: string }>)['2718'].workspaceId,
    'w1'
  )
  assert.equal(deps.ran.length, 1)
  await worker.deactivate()
})

test('no notebook workspace and no focused workspace is no_workspace, with no token written', async () => {
  const { worker, deps } = await mount({
    files: { '/lib/x.py': NB },
    readContext: null
  })
  await assert.rejects(worker.request('notebook.open', { path: '/lib/x.py', workspaceId: null }), code('no_workspace'))
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  await worker.deactivate()
})

test('orca tab create gets a 60 s timeout (it measured ~30 s, the default would give a false tab_failed)', async () => {
  const seen: { cmd: string; args: string[]; timeoutMs?: number }[] = []
  const { worker } = await mount({
    overrides: {
      run: {
        async run(cmd, args, o) {
          seen.push({ cmd, args, timeoutMs: o?.timeoutMs })
          return ok
        }
      }
    }
  })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  const tab = seen.filter((c) => c.args[0] === 'tab')
  assert.equal(tab.length, 1)
  assert.equal(tab[0].timeoutMs, 60_000)
  await worker.deactivate()
})

test('the next free port is used when a runtime already holds 2718', async () => {
  const taken = { port: 2718, notebook: '/w/b.py', terminalId: 'tx', workspaceId: 'w1', tokenFile: '/x', url: 'u', startedAt: 1 }
  const lines = MARIMO_LINES.map((l) => l.replaceAll('2718', '2719'))
  const url = 'http://localhost:2719/?access_token=tok'
  const { host, worker } = await mount({
    storage: { runtimes: { '2718': taken } },
    lines,
    commands: { [tabCommand('/orca/bin/orca', 'path:/w', url)]: ok }
  })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as { port: number }
  assert.equal(out.port, 2719)
  assert.deepEqual(Object.keys(runtimes(host)!).sort(), ['2718', '2719'])
  await worker.deactivate()
})

test('marimo never printing a URL fails with the last 20 lines and leaves nothing behind', async () => {
  const noise = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const { host, worker, deps } = await mount({ lines: noise })
  await assert.rejects(
    worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    (e: unknown) => {
      const message = String((e as Error).message ?? e)
      return (
        code('marimo_start_failed')(e) &&
        message.includes('line 30') &&
        message.includes('line 11') &&
        !message.includes('line 10')
      )
    }
  )
  assert.equal(runtimes(host), undefined, 'no runtime saved')
  assert.equal(deps.ran.length, 0, 'no orca tab create')
  assert.equal(await deps.fs.exists(TOKEN_FILE), false, 'token file removed')
  assert.deepEqual(host.callsOf('terminal.close'), [], 'the terminal stays open')
  assert.equal(host.callsOf('terminal.create').length, 1)
  await worker.deactivate()
})

test('a URL on another port is ignored: marimo_start_failed, no tab, no runtime', async () => {
  const { host, worker, deps } = await mount({ lines: ['  URL: http://localhost:9999'] })
  await assert.rejects(
    worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    code('marimo_start_failed')
  )
  assert.equal(runtimes(host), undefined, 'no runtime saved')
  assert.equal(deps.ran.length, 0, 'no orca tab create')
  assert.equal(await deps.fs.exists(TOKEN_FILE), false, 'token file removed')
  await worker.deactivate()
})

test('a folder workspace uses folder:<id> and retries once with active', async () => {
  const { worker, deps } = await mount({
    workspaces: [ws({ id: 'f1', kind: 'folder', path: '/w' })],
    commands: {
      [tabCommand('/orca/bin/orca', 'folder:f1')]: { code: 1, stdout: '', stderr: 'selector_not_found' },
      [tabCommand('/orca/bin/orca', 'active')]: ok
    }
  })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'f1' })
  assert.deepEqual(deps.ran, [tabCommand('/orca/bin/orca', 'folder:f1'), tabCommand('/orca/bin/orca', 'active')])
  await worker.deactivate()
})

test('without an orca binary the tab command runs in a terminal of the notebook workspace', async () => {
  const { host, worker, deps } = await mount({ overrides: { orcaBin: async () => null } })
  const out = (await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })) as { url: string }
  assert.equal(out.url, URL_2718)
  assert.equal(deps.ran.length, 0)
  const calls = host.callsOf('terminal.create') as { workspaceId: string; command: string }[]
  assert.equal(calls.length, 2)
  assert.equal(calls[1].workspaceId, 'w1')
  assert.equal(
    calls[1].command,
    `'orca' 'tab' 'create' --url 'http://localhost:2718/?access_token='"$(cat '${TOKEN_FILE}')" '--worktree' 'path:/w' '--json' >/dev/null`
  )
  await worker.deactivate()
})

test('without an orca binary the tab command reads the token from its file: no token in the shell history', async () => {
  const { host, worker } = await mount({
    workspaces: [ws({ id: 'f1', kind: 'folder', path: '/w' })],
    overrides: { orcaBin: async () => null }
  })
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'f1' })
  const calls = host.callsOf('terminal.create') as { command: string }[]
  const command = calls[1].command
  assert.ok(!command.includes('access_token=tok'), command)
  const one = (sel: string) =>
    `'orca' 'tab' 'create' --url 'http://localhost:2718/?access_token='"$(cat '${TOKEN_FILE}')" '--worktree' '${sel}' '--json' >/dev/null`
  assert.equal(command, `${one('folder:f1')} || ${one('active')}`)
  await worker.deactivate()
})

test('a tab command that timed out (exit 124) is not retried with active: one run, tab_failed', async () => {
  const { worker, deps } = await mount({
    workspaces: [ws({ id: 'f1', kind: 'folder', path: '/w' })],
    commands: {
      [tabCommand('/orca/bin/orca', 'folder:f1')]: { code: 124, stdout: '', stderr: 'orca: timed out' },
      [tabCommand('/orca/bin/orca', 'active')]: ok
    }
  })
  await assert.rejects(worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'f1' }), code('tab_failed'))
  assert.deepEqual(deps.ran, [tabCommand('/orca/bin/orca', 'folder:f1')])
  await worker.deactivate()
})

test('the token file is removed before it is written, so it is always created fresh', async () => {
  const { worker, deps } = await mount()
  const order: string[] = []
  const { remove, writeText } = deps.fs
  deps.fs.remove = async (p) => {
    order.push(`remove ${p}`)
    return remove(p)
  }
  deps.fs.writeText = async (p, t, m) => {
    order.push(`write ${p}`)
    return writeText(p, t, m)
  }
  await worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' })
  assert.deepEqual(order.slice(0, 2), [`remove ${TOKEN_FILE}`, `write ${TOKEN_FILE}`])
  await worker.deactivate()
})

const SANDBOX_HINT =
  "A first sandbox start installs the notebook's packages and can take longer: when the terminal has finished, press Open again."

test('a sandbox start that times out says why; an env start does not', async () => {
  const noise = ['installing...']
  const sandbox = await mount({ lines: noise, files: { '/w/a.py': INLINE } })
  await assert.rejects(
    sandbox.worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    (e: unknown) => code('marimo_start_failed')(e) && String((e as Error).message).includes(SANDBOX_HINT)
  )
  await sandbox.worker.deactivate()
  const env = await mount({ lines: noise })
  await assert.rejects(
    env.worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    (e: unknown) => code('marimo_start_failed')(e) && !String((e as Error).message).includes('sandbox')
  )
  await env.worker.deactivate()
})

test('a failing tab command is tab_failed, and the running marimo stays recorded', async () => {
  const { host, worker } = await mount({
    commands: { [tabCommand('/orca/bin/orca', 'path:/w')]: { code: 1, stdout: '', stderr: 'no browser' } }
  })
  await assert.rejects(worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }), code('tab_failed'))
  assert.deepEqual(Object.keys(runtimes(host)!), ['2718'])
  await worker.deactivate()
})

test('a notebook path that is not absolute, or starts with -, is invalid_path and starts nothing', async () => {
  const { host, worker, deps } = await mount({ files: { 'a.py': NB, '-x.py': NB } })
  for (const path of ['a.py', '-x.py', '../w/a.py', '']) {
    await assert.rejects(worker.request('notebook.open', { path, workspaceId: 'w1' }), code('invalid_path'))
  }
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(deps.ran.length, 0)
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  assert.equal(runtimes(host), undefined)
  await worker.deactivate()
})

test('an env without marimo is env_missing: no token file, no terminal, no runtime', async () => {
  const { host, worker, deps } = await mount({ marimo: false })
  await assert.rejects(worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }), code('env_missing'))
  await assert.rejects(
    worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    (e: unknown) =>
      (e as Error).message === 'Env "default" has no marimo yet. Create it in the Envs tab.'
  )
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  assert.equal(runtimes(host), undefined)
  assert.equal(deps.ran.length, 0)
  await worker.deactivate()
})

test("a project env whose bin/marimo is gone is env_missing, named after that env", async () => {
  const env: EnvRecord = { id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }
  const { host, worker } = await mount({
    marimo: false,
    storage: { envs: [env], projectEnvs: { p1: 'existing:ab' } }
  })
  await assert.rejects(
    worker.request('notebook.open', { path: '/w/a.py', workspaceId: 'w1' }),
    (e: unknown) => code('env_missing')(e) && String((e as Error).message).includes('Env "proj" has no marimo yet')
  )
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})

test('a host failure while looking for the focused workspace is rethrown, not read as no workspace', async () => {
  const { host, worker, deps } = await mount({
    files: { '/lib/x.py': NB },
    readContext: () => {
      throw hostError('host_unavailable', 'Orca is not answering')
    }
  })
  await assert.rejects(
    worker.request('notebook.open', { path: '/lib/x.py', workspaceId: null }),
    (e: unknown) => code('host_unavailable')(e) && !code('no_workspace')(e)
  )
  assert.equal(await deps.fs.exists(TOKEN_FILE), false)
  assert.deepEqual(host.callsOf('terminal.create'), [])
  await worker.deactivate()
})
