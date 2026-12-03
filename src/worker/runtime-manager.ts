// Runtime manager: owns the full lifecycle of plugin-started marimo servers, their secret files
// (`.token` and `.open.html`), process ownership reconciliation, Orca tab / system browser opening,
// and stuck-tab recovery.
import type { JsonValue } from 'orca/worker'
import { resolveLaunchEnv, type LaunchEnv } from '../core/envs'
import { pluginError } from '../core/errors'
import { buildLaunchCommand, findFreePort, parseMarimoUrl, tabSelector } from '../core/launch'
import { parseNotebookMeta } from '../core/notebook'
import { ownServerUrl, redirectHtml } from '../core/open-redirect'
import { defaultPaths } from '../core/paths'
import {
  liveServers as liveServersOf,
  matchesOwnedServer,
  parseLsof,
  parsePs,
  reconcile,
  type LiveServer
} from '../core/runtimes'
import { joinCommand, shellQuote } from '../core/shell'
import type { OpenIn, RuntimeRow, StoredRuntime } from '../protocol'
import type { Deps } from './deps'
import { listEnvs, projectEnvId } from './env-store'
import { quietCwd } from './uv-env'
import { findWorkspace, workspaceForNotebook, type Workspace } from './workspaces'

const RUNTIMES_KEY = 'runtimes'
export const OPEN_IN_KEY = 'openIn'

// The worker's PATH is not the user's: absolute paths only.
const PS = '/bin/ps'
const LSOF = '/usr/sbin/lsof'

/** marimo gets 30 s to print its URL: 60 reads, 500 ms apart. */
const POLL_MS = 500
const MAX_POLLS = 60
const TIMEOUT_MS = 30_000
const TAIL_LINES = 20

/** Measured ~30 s on a real machine; 2x that. With the 30 s start, a launch stays under Orca's 120 s request cap. */
const TAB_CREATE_TIMEOUT_MS = 60_000
/** How long a new tab may sit on the token URL before it is checked (marimo redirects it within milliseconds). */
const RECOVERY_WAIT_MS = 10_000
/** `tab show` and `tab close` are quick; a hung Orca must not keep the background check alive for long. */
const TAB_CHECK_TIMEOUT_MS = 15_000
/** The redirect file stays this long: the browser reads it within a moment of the opener returning. */
const OPEN_FILE_CLEANUP_MS = 30_000

/** Validated launch inputs produced by `prepareLaunch`, consumed by `startNotebook` without re-running preflight. */
export interface PreparedLaunch {
  launch: LaunchEnv
  workspaceId: string
  ws: Workspace | null
  openIn: OpenIn
}

export interface LaunchResult {
  url: string
  port: number
  warning: 'marimo-only' | null
}

// Per-Deps redirect-file write tracker so an older 30 s timer never deletes a newer file,
// and state never leaks across worker instances or tests.
interface RedirectTracker {
  writes: number
  latest: Map<string, number>
}
const redirectTrackers = new WeakMap<Deps, RedirectTracker>()

function redirectTracker(deps: Deps): RedirectTracker {
  let tracker = redirectTrackers.get(deps)
  if (!tracker) {
    tracker = { writes: 0, latest: new Map() }
    redirectTrackers.set(deps, tracker)
  }
  return tracker
}

// ---- Storage & process discovery ----

async function loadRuntimes(deps: Deps): Promise<Record<string, StoredRuntime>> {
  const value = await deps.orca.storage.get(RUNTIMES_KEY)
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as unknown as Record<string, StoredRuntime>)
    : {}
}

async function saveRuntime(deps: Deps, runtime: StoredRuntime): Promise<void> {
  const all = await loadRuntimes(deps)
  all[String(runtime.port)] = runtime
  await deps.orca.storage.set(RUNTIMES_KEY, all as unknown as JsonValue)
}

/**
 * Removes records by port. It re-reads storage first, so a runtime that `notebook.open` saved
 * while a scan was running is not undone.
 */
async function dropRuntimes(deps: Deps, ports: string[]): Promise<void> {
  if (ports.length === 0) return
  const all = await loadRuntimes(deps)
  let changed = false
  for (const port of ports) {
    if (port in all) {
      delete all[port]
      changed = true
    }
  }
  if (changed) await deps.orca.storage.set(RUNTIMES_KEY, all as unknown as JsonValue)
}

/** Every marimo server listening on this computer, from `ps` and `lsof`. Rejects when either cannot run. */
async function liveServers(deps: Deps): Promise<LiveServer[]> {
  const ps = await deps.run.run(PS, ['-axo', 'pid=,args='])
  if (ps.code !== 0) {
    throw new Error(`Could not list processes: ${(ps.stderr || ps.stdout).trim() || `ps exited with ${ps.code}`}`)
  }
  // lsof exits 1 when nothing listens, and 1 again for a warning with output: only a missing or
  // timed-out binary is a failure.
  const lsof = await deps.run.run(LSOF, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn'])
  if (lsof.code === 127 || lsof.code === 124) {
    throw new Error(`Could not list listening ports: ${lsof.stderr.trim() || `lsof exited with ${lsof.code}`}`)
  }
  return liveServersOf(parsePs(ps.stdout), parseLsof(lsof.stdout))
}

/** The stored record of a server this plugin started; anything else is refused. */
async function ownedRuntime(deps: Deps, port: number): Promise<StoredRuntime> {
  const own = (await loadRuntimes(deps))[String(port)]
  if (!own) {
    throw pluginError('not_owned', `The marimo on port ${port} was not started by this plugin.`)
  }
  return own
}

/** The live server on this port that was started with this record's token file, if any. */
async function findLiveOwned(deps: Deps, own: StoredRuntime): Promise<LiveServer | undefined> {
  return (await liveServers(deps)).find((s) => matchesOwnedServer(s, own))
}

// ---- Secret-file lifecycle (`.token` and `.open.html`) ----

const runDirOf = (deps: Deps): string => defaultPaths(deps.home).runDir
const tokenFilePath = (deps: Deps, port: number): string => `${runDirOf(deps)}/${port}.token`
const openFilePath = (deps: Deps, port: number): string => `${runDirOf(deps)}/${port}.open.html`

/** Creates `<runDir>/<port>.token` fresh with mode 0600 inside a 0700 run folder. */
async function writeTokenFile(deps: Deps, port: number, token: string): Promise<string> {
  const dir = runDirOf(deps)
  const file = tokenFilePath(deps, port)
  await deps.fs.mkdirp(dir, 0o700)
  // Removed first so the file is always created fresh with 0600, never rewritten in a looser one.
  await deps.fs.remove(file).catch(() => {})
  await deps.fs.writeText(file, token, 0o600)
  return file
}

/** Deletes the redirect file of a port now (a stopped or gone server); its timer then does nothing. */
async function removeOpenFile(deps: Deps, port: number): Promise<void> {
  if (!Number.isInteger(port)) return
  const file = openFilePath(deps, port)
  redirectTracker(deps).latest.delete(file)
  await deps.fs.remove(file).catch(() => {})
}

/**
 * Deletes a record's token file, but only ever inside the plugin's own run folder (the record came from
 * storage), and with it the redirect file of "Open in: system browser".
 */
async function removeRuntimeSecrets(deps: Deps, own: StoredRuntime): Promise<void> {
  const dir = runDirOf(deps)
  if (own.tokenFile.startsWith(`${dir}/`)) await deps.fs.remove(own.tokenFile).catch(() => {})
  await removeOpenFile(deps, own.port)
}

/**
 * Deletes every `*.open.html` in the run dir (never a token file): a worker restart loses the 30 s timers,
 * so a redirect file written just before it would otherwise stay. A missing run dir is fine.
 */
export async function sweepOpenFiles(deps: Deps): Promise<void> {
  const dir = runDirOf(deps)
  const entries = await deps.fs.listDir(dir).catch(() => [])
  for (const e of entries) {
    if (!e.dir && e.name.endsWith('.open.html')) await deps.fs.remove(`${dir}/${e.name}`).catch(() => {})
  }
}

// ---- "Open in" (Orca tab vs system browser) & stuck-tab recovery ----

/** The stored choice; anything but `system` (absent, unknown, a wrong type) is the default, `orca`. */
export async function loadOpenIn(deps: Deps): Promise<OpenIn> {
  return (await deps.orca.storage.get(OPEN_IN_KEY)) === 'system' ? 'system' : 'orca'
}

/** The program that opens a file with the user's default app; refused where there is none we know. */
function systemOpener(deps: Deps): string {
  // Absolute, like /bin/ps: the worker's PATH is not the user's.
  if (deps.platform === 'darwin') return '/usr/bin/open'
  if (deps.platform === 'linux') return 'xdg-open'
  throw pluginError(
    'unsupported_platform',
    `Opening in the system browser is not supported on ${deps.platform}. Choose "Orca" in Open in.`
  )
}

/**
 * Shows `url` in the system's default browser without the token in any command line or terminal: writes
 * `<runDir>/<port>.open.html` (mode 0600, replacing an older one) that redirects to the URL and hands only
 * that path to `/usr/bin/open` / `xdg-open`. The file is deleted after 30 s. The URL must be this plugin's own
 * server on `port`.
 */
async function openInSystem(deps: Deps, url: string, port: number): Promise<void> {
  const opener = systemOpener(deps)
  if (ownServerUrl(url, port) === null) {
    throw pluginError('open_failed', `Refusing to open a URL that is not the plugin's own server on port ${port}.`)
  }
  const cwd = await quietCwd(deps)
  const file = openFilePath(deps, port)
  await deps.fs.mkdirp(runDirOf(deps), 0o700)
  // Removed first so the file is always created fresh with 0600, never rewritten in a looser one.
  await deps.fs.remove(file).catch(() => {})
  await deps.fs.writeText(file, redirectHtml(url), 0o600)
  const tracker = redirectTracker(deps)
  const mine = ++tracker.writes
  tracker.latest.set(file, mine)

  const result = await deps.run.run(opener, [file], { cwd })
  if (result.code !== 0) {
    await deps.fs.remove(file).catch(() => {})
    tracker.latest.delete(file)
    const why = (result.stderr || result.stdout).trim() || `exit ${result.code}`
    throw pluginError('open_failed', `marimo is running, but the system browser did not open (${why}).`)
  }
  void deps
    .sleep(OPEN_FILE_CLEANUP_MS)
    .then(async () => {
      if (tracker.latest.get(file) !== mine) return
      tracker.latest.delete(file)
      await deps.fs.remove(file)
    })
    .catch(() => {})
}

/**
 * The `--url <url>` argument for a terminal line, with the token read from its file by the shell
 * (`"$(cat <file>)"`) so the secret never lands in the shell history. A URL without a token is quoted as is.
 */
function urlFromTokenFile(url: string, tokenFile: string): string {
  const key = 'access_token='
  const at = url.indexOf(key)
  if (at === -1) return `--url ${shellQuote(url)}`
  const prefix = url.slice(0, at + key.length)
  const rest = url.slice(at + key.length)
  const end = rest.search(/[&#]/)
  const suffix = end === -1 ? '' : rest.slice(end)
  return `--url ${shellQuote(prefix)}"$(cat ${shellQuote(tokenFile)})"${suffix === '' ? '' : shellQuote(suffix)}`
}

/** The `orca.log` line of one open step; never the URL or the token, only the port, mode, workspace selector kind and tab. */
function logOpenStep(deps: Deps, fields: Record<string, string | number>): void {
  try {
    deps.orca.log(`open ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  } catch {
    // a log line must never fail an open
  }
}

/** The selector's kind (`path`, `folder`, `active`), not its value. */
const selectorKind = (selector: string): string => selector.split(':')[0]

/** `browserPageId` of an `orca tab create --json` answer, or null when the answer has none. */
function browserPageId(stdout: string): string | null {
  try {
    const id = (JSON.parse(stdout) as { result?: { browserPageId?: unknown } } | null)?.result?.browserPageId
    return typeof id === 'string' && id !== '' ? id : null
  } catch {
    return null
  }
}

/**
 * Defensive, not a root-cause fix: a tab was once seen stuck loading on the token URL (marimo answers it with a
 * redirect at once). 10 s after the open, a tab that still exists, still shows the token URL and has not loaded is
 * replaced by a tab on the plain server URL (the first request already set marimo's session cookie) and closed.
 * Never throws; the outcome is one log line without the token.
 */
async function recoverStuckTab(deps: Deps, bin: string, selector: string, port: number, pageId: string): Promise<void> {
  const log = (recovery: string) => logOpenStep(deps, { port, tab: pageId, recovery })
  try {
    await deps.sleep(RECOVERY_WAIT_MS)
    const shown = await deps.run.run(bin, ['tab', 'show', '--page', pageId, '--json'], { timeoutMs: TAB_CHECK_TIMEOUT_MS })
    if (shown.code !== 0) return log('check-failed')
    const tab = (JSON.parse(shown.stdout) as { result?: { tab?: { url?: unknown; loaded?: unknown } } } | null)?.result?.tab
    if (typeof tab?.url !== 'string' || typeof tab.loaded !== 'boolean') return log('check-failed')
    if (!tab.url.includes('access_token=') || tab.loaded) return log('no')

    const plain = `http://localhost:${port}/`
    const created = await deps.run.run(bin, ['tab', 'create', '--url', plain, '--worktree', selector, '--json'], {
      timeoutMs: TAB_CREATE_TIMEOUT_MS
    })
    if (created.code !== 0) return log('failed')
    const closed = await deps.run.run(bin, ['tab', 'close', '--page', pageId, '--json'], { timeoutMs: TAB_CHECK_TIMEOUT_MS })
    log(closed.code === 0 ? 'taken' : 'taken-close-failed')
  } catch {
    log('check-failed')
  }
}

/**
 * `orca tab create` through the resolved binary; with none, in a terminal (which has `orca` on PATH). `port` is the
 * plugin's own server: the recovery of a stuck tab only ever opens that port.
 */
async function openTab(
  deps: Deps,
  workspaceId: string,
  ws: Workspace | null,
  url: string,
  tokenFile: string,
  port: number
): Promise<void> {
  let selector = ws ? tabSelector(ws) : 'active'
  // A folder selector is unverified against a real folder workspace, so it gets one retry with `active`.
  const retry = ws?.kind === 'folder'
  const argv = (sel: string) => ['tab', 'create', '--url', url, '--worktree', sel, '--json']
  const bin = await deps.orcaBin().catch(() => null)

  if (bin === null) {
    // `>/dev/null`: the `--json` answer repeats the URL, token included; keep it out of the scrollback.
    const command = (sel: string) =>
      `${joinCommand(['orca', 'tab', 'create'])} ${urlFromTokenFile(url, tokenFile)} ${joinCommand(['--worktree', sel, '--json'])} >/dev/null`
    await deps.orca.host.call('terminal.create', {
      workspaceId,
      title: 'marimo: open tab',
      command: retry ? `${command(selector)} || ${command('active')}` : command(selector)
    })
    // The terminal's answer is not read, so there is no tab id and no check.
    logOpenStep(deps, { port, mode: 'orca', workspace: selectorKind(selector), tab: 'none', recovery: 'none' })
    return
  }

  const opts = { timeoutMs: TAB_CREATE_TIMEOUT_MS }
  let result = await deps.run.run(bin, argv(selector), opts)
  // Retry only a fast failure: after a timeout (124) a second try would overrun the panel's request budget.
  if (result.code !== 0 && result.code !== 124 && retry) {
    selector = 'active'
    result = await deps.run.run(bin, argv(selector), opts)
  }
  if (result.code !== 0) {
    throw pluginError(
      'tab_failed',
      `marimo is running, but the browser tab did not open (${(result.stderr || result.stdout).trim() || `exit ${result.code}`}). Open ${url} yourself.`
    )
  }

  const pageId = browserPageId(result.stdout)
  logOpenStep(deps, {
    port,
    mode: 'orca',
    workspace: selectorKind(selector),
    tab: pageId ?? 'unknown',
    recovery: pageId === null ? 'none' : 'pending'
  })
  // Not awaited: the request answers now, the check runs 10 s later.
  if (pageId !== null) void recoverStuckTab(deps, bin, selector, port, pageId)
}

/**
 * Shows a running server's URL the way "Open in" says: an Orca browser tab (the default), or the system's
 * default browser through a private redirect file, so the token is in no command line. `openIn` is read
 * from storage when not given.
 */
async function showNotebook(
  deps: Deps,
  target: { workspaceId: string; ws: Workspace | null; url: string; tokenFile: string; port: number },
  openIn?: OpenIn
): Promise<void> {
  if ((openIn ?? (await loadOpenIn(deps))) === 'system') {
    await openInSystem(deps, target.url, target.port)
    logOpenStep(deps, { port: target.port, mode: 'system' })
    return
  }
  return openTab(deps, target.workspaceId, target.ws, target.url, target.tokenFile, target.port)
}

/** Shows a running server of this plugin (an Orca tab or the system browser, per "Open in") with the url and token file it stored. */
async function showRuntime(deps: Deps, own: StoredRuntime): Promise<void> {
  await showNotebook(deps, {
    workspaceId: own.workspaceId,
    ws: await findWorkspace(deps, own.workspaceId),
    url: own.url,
    tokenFile: own.tokenFile,
    port: own.port
  })
}

/**
 * Opens a tab on the server this plugin already runs for `notebook` (same checks as `runtime.reopen`: the
 * live server must carry the stored token file) and returns its record; null when there is none, so the
 * caller starts a new one. With no stored record for the file, ps and lsof are not run at all; if they
 * fail, the answer is null too (a missed reuse must not block opening).
 */
async function reuseRunning(deps: Deps, notebook: string): Promise<StoredRuntime | null> {
  const candidates = Object.values(await loadRuntimes(deps)).filter((r) => r.notebook === notebook)
  if (candidates.length === 0) return null
  let live: LiveServer[]
  try {
    live = await liveServers(deps)
  } catch {
    return null
  }
  const own = candidates.find((r) => live.some((s) => matchesOwnedServer(s, r)))
  if (!own) return null
  await showRuntime(deps, own)
  return own
}

// ---- Public API ----

/**
 * The env a notebook runs in, resolved exactly as `notebook.open` does it: inline deps -> a sandbox
 * on the default env; else the project's env; else the default env. `terminalWorkspace` is null
 * when no workspace holds the notebook and none is focused.
 */
export async function resolveNotebookEnv(
  deps: Deps,
  notebook: string,
  workspaceId: string | null
): Promise<{ launch: LaunchEnv; terminalWorkspace: string | null; ws: Workspace | null }> {
  const meta = parseNotebookMeta(await deps.fs.readText(notebook, 1024 * 1024))
  const { id, ws } = await workspaceForNotebook(deps, notebook, workspaceId)
  const launch = resolveLaunchEnv({
    hasInlineDeps: meta.hasInlineDeps,
    projectEnvId: await projectEnvId(deps, ws?.projectId),
    envs: await listEnvs(deps),
    defaultEnvId: 'default'
  })
  return { launch, terminalWorkspace: id, ws }
}

/**
 * Validates every reason a launch is refused before anything starts: an env without a marimo (the virtual
 * default that was never created, or one that lost it), no workspace to put the terminal in, or a system
 * browser that cannot be used on this platform. A flow that writes a file first (`library.new`) calls this
 * before the write and passes the returned `PreparedLaunch` to `startNotebook` so preflight runs only once.
 */
export async function prepareLaunch(
  deps: Deps,
  target: { launch: LaunchEnv; terminalWorkspace: string | null; ws: Workspace | null }
): Promise<PreparedLaunch> {
  if (!(await deps.fs.exists(`${target.launch.env.path}/bin/marimo`))) {
    throw pluginError('env_missing', `Env "${target.launch.env.name}" has no marimo yet. Create it in the Envs tab.`)
  }
  if (target.terminalWorkspace === null) throw pluginError('no_workspace', 'Focus a workspace first')
  // Chosen once, before anything starts: a system browser that cannot be used refuses here, not after marimo runs.
  const openIn = await loadOpenIn(deps)
  if (openIn === 'system') systemOpener(deps)
  return { launch: target.launch, workspaceId: target.terminalWorkspace, ws: target.ws, openIn }
}

/**
 * Starts marimo for `path` using a validated `PreparedLaunch`: writes the 0600 token file, starts marimo
 * in a terminal, waits for its URL, records the runtime, and opens the tab or system browser.
 */
export async function startNotebook(deps: Deps, path: string, prepared: PreparedLaunch): Promise<LaunchResult> {
  const { launch, workspaceId, ws, openIn } = prepared
  const taken = Object.keys(await loadRuntimes(deps)).map(Number)
  const port = await findFreePort(deps.isPortFree, taken)
  const token = deps.randomToken()
  const tokenFile = await writeTokenFile(deps, port, token)

  const base = path.slice(path.lastIndexOf('/') + 1)
  const { terminalId } = await deps.orca.host.call('terminal.create', {
    workspaceId,
    title: `marimo: ${base}`,
    command: buildLaunchCommand({
      marimo: `${launch.env.path}/bin/marimo`,
      mode: launch.mode,
      port,
      tokenFile,
      notebook: path
    })
  })

  const started = deps.now()
  let lines: string[] = []
  let url: string | null = null
  for (let poll = 0; poll < MAX_POLLS && deps.now() - started < TIMEOUT_MS; poll++) {
    if (poll > 0) await deps.sleep(POLL_MS)
    try {
      lines = (await deps.orca.host.call('terminal.read', { terminalId })).lines
    } catch {
      continue // the terminal may not be readable yet
    }
    url = parseMarimoUrl(lines, token, port)
    if (url !== null) break
  }

  if (url === null) {
    // The terminal stays open for the user to read; nothing else is kept.
    await deps.fs.remove(tokenFile).catch(() => {})
    const tail = lines.slice(-TAIL_LINES).join('\n')
    const hint =
      launch.mode === 'sandbox'
        ? " A first sandbox start installs the notebook's packages and can take longer: when the terminal has finished, press Open again."
        : ''
    throw pluginError('marimo_start_failed', `marimo did not print a URL within 30 s.${hint} Terminal output:\n${tail}`)
  }

  await saveRuntime(deps, {
    port,
    notebook: path,
    terminalId,
    workspaceId,
    tokenFile,
    url,
    startedAt: deps.now(),
    envId: launch.env.id
  })
  await showNotebook(deps, { workspaceId, ws, url, tokenFile, port }, openIn)
  return { url, port, warning: launch.mode === 'env' ? launch.warning : null }
}

/**
 * The whole `notebook.open` flow for one file: validate the path, resolve its env, then reuse the owned
 * server that already runs this file, or start marimo. The warning is the one the env would give today.
 */
export async function openNotebook(deps: Deps, path: string, workspaceId: string | null): Promise<LaunchResult> {
  // The path reaches a shell command and `marimo`: never a relative path or one marimo could read as a flag.
  if (!path.startsWith('/')) {
    throw pluginError('invalid_path', 'The notebook path must be absolute and cannot start with -')
  }
  const resolved = await resolveNotebookEnv(deps, path, workspaceId)
  const warning = resolved.launch.mode === 'env' ? resolved.launch.warning : null
  const running = await reuseRunning(deps, path)
  if (running) return { url: running.url, port: running.port, warning }
  const prepared = await prepareLaunch(deps, resolved)
  return startNotebook(deps, path, prepared)
}

/** Lists all live and starting marimo servers, dropping gone records and cleaning up their secret files. */
export async function listRuntimes(deps: Deps): Promise<{ rows: RuntimeRow[] }> {
  const stored = await loadRuntimes(deps)
  const { rows, keep } = reconcile(stored, await liveServers(deps), deps.now())
  const gone = Object.keys(stored).filter((port) => !(port in keep))
  await dropRuntimes(deps, gone)
  for (const port of gone) await removeRuntimeSecrets(deps, stored[port])
  return { rows }
}

/** Reopens an owned live server in an Orca tab or system browser; drops the record and secrets if gone. */
export async function reopenRuntime(deps: Deps, port: number): Promise<{ ok: true }> {
  const own = await ownedRuntime(deps, port)
  if (!(await findLiveOwned(deps, own))) {
    await dropRuntimes(deps, [String(port)])
    await removeRuntimeSecrets(deps, own)
    throw pluginError('not_owned', `The marimo on port ${port} is no longer running. Open the notebook again.`)
  }
  await showRuntime(deps, own)
  return { ok: true as const }
}

/** Stops an owned server by closing its terminal, cleaning up its secret files and stored record. */
export async function stopRuntime(deps: Deps, port: number): Promise<{ ok: true }> {
  const own = await ownedRuntime(deps, port)
  try {
    await deps.orca.host.call('terminal.close', { terminalId: own.terminalId })
  } catch (e) {
    // The user may have closed the terminal already: then the server is gone and we clean up. If it
    // still runs, the host refused: keep the record and token so the server is not lost.
    if (await findLiveOwned(deps, own)) {
      const reason = e instanceof Error ? e.message : String(e)
      throw new Error(`Could not stop marimo on port ${port}: ${reason}. Close its terminal yourself.`)
    }
  }
  await removeRuntimeSecrets(deps, own)
  await dropRuntimes(deps, [String(port)])
  return { ok: true as const }
}

/**
 * Whether a server this plugin started with this env is running or still starting (as `runtimes.list` would
 * show it owned). A record without an `envId` (saved before it was recorded) counts when its live server
 * (the stored port, started with the stored token file) runs a program under `<env path>/bin/`. With no
 * record that could name the env, ps and lsof are not run; when they cannot run it rejects with
 * `runtime_check_failed`, so the caller refuses rather than guess.
 */
export async function isEnvInUse(deps: Deps, env: { id: string; path: string }): Promise<boolean> {
  const all = Object.values(await loadRuntimes(deps))
  const named = all.filter((r) => r.envId === env.id)
  const old = all.filter((r) => r.envId === undefined)
  if (named.length === 0 && old.length === 0) return false
  let live: LiveServer[]
  try {
    live = await liveServers(deps)
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e)
    throw pluginError('runtime_check_failed', `Nothing was changed: could not check whether a marimo is using this env. ${why}`)
  }
  if (named.length > 0) {
    const { keep } = reconcile(Object.fromEntries(named.map((r) => [String(r.port), r])), live, deps.now())
    if (Object.keys(keep).length > 0) return true
  }
  const prefix = `${env.path}/bin/`
  return old.some((r) => live.some((s) => matchesOwnedServer(s, r) && s.args.trimStart().startsWith(prefix)))
}
