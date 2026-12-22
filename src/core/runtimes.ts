// Finding marimo servers: parse `ps` and `lsof` output, and match what is live against the
// servers this plugin started. Pure: the handler runs the commands.
import type { RuntimeRow, StoredRuntime } from '../protocol'

/** A stored server that is not listening yet gets this long before it is forgotten. */
export const STARTING_MS = 60_000

/** `ps -axo pid=,args=` -> one entry per `pid args` line. */
export function parsePs(text: string): { pid: number; args: string }[] {
  const out: { pid: number; args: string }[] = []
  for (const line of text.split('\n')) {
    const found = /^\s*(\d+)\s+(\S.*)$/.exec(line)
    if (found) out.push({ pid: Number(found[1]), args: found[2] })
  }
  return out
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'grep', 'rg', 'ps'])
const SERVER = /(^|[/\s])marimo\s+(edit|run)\b/

/** A `marimo edit|run` command line, unless a shell, grep, rg or ps merely carries it as text. */
export function isMarimoServer(args: string): boolean {
  if (!SERVER.test(args)) return false
  const first = args.trim().split(/\s+/)[0]
  return !SHELLS.has(first.slice(first.lastIndexOf('/') + 1))
}

/** `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: `p<pid>` lines, each followed by `n<host>:<port>` lines (and `f` lines, ignored). */
export function parseLsof(text: string): Map<number, number[]> {
  const ports = new Map<number, number[]>()
  let pid: number | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      pid = Number(line.slice(1))
      if (!Number.isInteger(pid)) pid = null
    } else if (line.startsWith('n') && pid !== null) {
      const port = Number(line.slice(line.lastIndexOf(':') + 1))
      if (!Number.isInteger(port) || port <= 0) continue
      const list = ports.get(pid) ?? []
      if (!list.includes(port)) list.push(port)
      ports.set(pid, list)
    }
  }
  return ports
}

/** marimo flags whose value is the next word (the `--flag=value` form is one word and needs no entry). */
const VALUE_FLAGS = new Set([
  '-p',
  '--port',
  '--host',
  '--proxy',
  '--base-url',
  '--token-password',
  '--token-password-file',
  '--allow-origins',
  '--session-ttl',
  '--timeout'
])

/**
 * The notebook a marimo command line names, or null. `ps` does not quote arguments, so a path with spaces
 * is put together again: it ends at the last word ending in `.py`, and starts at the first word beginning
 * with `/` after the flag (and its value) before it, or right after that flag when there is none (a relative
 * path). Words after `--` belong to the notebook itself. Still ambiguous: a path with a word that starts
 * with `-` and a letter; a relative path with a word that starts with `/`; a value of a flag not listed
 * above, or of a path with spaces, before a relative path; an argument of `marimo run` ending in `.py`.
 */
function notebookOf(args: string): string | null {
  const command = SERVER.exec(args)
  if (!command) return null
  const after = args.slice(command.index + command[0].length).split(/\s--(?=\s|$)/)[0]
  const words = [...after.matchAll(/\S+/g)].map((m) => ({ text: m[0], at: m.index, end: m.index + m[0].length }))
  const isFlag = (word: string) => /^--?[A-Za-z]/.test(word)
  let last = words.length - 1
  while (last >= 0 && (isFlag(words[last].text) || !words[last].text.endsWith('.py'))) last--
  if (last < 0) return null
  let first = last
  while (first > 0 && !isFlag(words[first - 1].text)) first--
  const flag = words[first - 1]?.text
  // `--sandbox` takes `uv` in some marimo versions and nothing in others.
  if (first < last && flag !== undefined && (VALUE_FLAGS.has(flag) || (flag === '--sandbox' && words[first].text === 'uv'))) {
    first++
  }
  const absolute = words.slice(first, last + 1).find((w) => w.text.startsWith('/'))
  return after.slice((absolute ?? words[first]).at, words[last].end)
}

export interface LiveServer {
  pid: number
  port: number
  args: string
}

/**
 * Whether `server` is the live marimo process this plugin started for `runtime`:
 * the port alone is not proof — the process command line must also carry the stored token file.
 */
export function matchesOwnedServer(server: LiveServer, runtime: StoredRuntime): boolean {
  return server.port === runtime.port && server.args.includes(runtime.tokenFile)
}

/**
 * Whether a marimo process started with `runtime`'s token file exists at all, listening or not: a first
 * sandbox start installs packages for minutes before it listens.
 */
export function isProcessAlive(runtime: StoredRuntime, processes: { args: string }[]): boolean {
  return processes.some((p) => isMarimoServer(p.args) && p.args.includes(runtime.tokenFile))
}

/** The `--port N`, `--port=N` or `-p N` a marimo command line names, if any. */
function portArg(args: string): number | null {
  const after = args.slice(args.search(SERVER))
  const found = /(?:^|\s)(?:--port|-p)(?:=|\s+)(\d+)(?=\s|$)/.exec(after)
  return found ? Number(found[1]) : null
}

/**
 * One server per marimo process. Its port is the `--port` argument when that port is among the
 * process's listening sockets (marimo's kernels listen on other, random ports of the same pid: those are
 * ignored); without `--port` it is the lowest listening port. A process listening nowhere has no row yet.
 */
export function liveServers(
  processes: { pid: number; args: string }[],
  listening: Map<number, number[]>
): LiveServer[] {
  const out: LiveServer[] = []
  for (const p of processes) {
    if (!isMarimoServer(p.args)) continue
    const ports = listening.get(p.pid) ?? []
    const wanted = portArg(p.args)
    const port = wanted !== null ? (ports.includes(wanted) ? wanted : null) : ports.length > 0 ? Math.min(...ports) : null
    if (port !== null) out.push({ pid: p.pid, port, args: p.args })
  }
  return out
}

/**
 * Rows for the panel and the stored runtimes to keep. A live server on a port the plugin stored, whose
 * arguments carry the stored token file, is `owned` with its url, and wins the port over any other server
 * on it; any other live server is foreign (no token, so no url). A stored server not listening yet is
 * `starting` while a marimo process carries its token file, however long that takes. Without such a process
 * it is `starting` for `STARTING_MS` and only while no other server holds its port, then forgotten.
 */
export function reconcile(
  stored: Record<string, StoredRuntime>,
  live: LiveServer[],
  now: number,
  processes: { args: string }[] = []
): { rows: RuntimeRow[]; keep: Record<string, StoredRuntime> } {
  const rows = new Map<number, RuntimeRow>()
  const keep: Record<string, StoredRuntime> = {}

  const isOwned = (server: LiveServer): boolean => {
    const own = stored[String(server.port)]
    return own !== undefined && matchesOwnedServer(server, own)
  }
  // Owned servers first: a foreign server on the same port number (another address) must not hide ours.
  for (const server of [...live].sort((a, b) => Number(isOwned(b)) - Number(isOwned(a)))) {
    if (rows.has(server.port)) continue
    const own = stored[String(server.port)]
    if (own && matchesOwnedServer(server, own)) {
      keep[String(own.port)] = own
      rows.set(server.port, {
        port: server.port,
        pid: server.pid,
        notebook: own.notebook,
        owned: true,
        url: own.url,
        terminalId: own.terminalId,
        startedAt: own.startedAt,
        state: 'running'
      })
    } else {
      rows.set(server.port, {
        port: server.port,
        pid: server.pid,
        notebook: notebookOf(server.args),
        owned: false,
        url: null,
        terminalId: null,
        startedAt: null,
        state: 'running'
      })
    }
  }

  for (const own of Object.values(stored)) {
    if (String(own.port) in keep) continue
    if (!isProcessAlive(own, processes) && (rows.has(own.port) || now - own.startedAt >= STARTING_MS)) continue
    keep[String(own.port)] = own
    rows.set(own.port, {
      port: own.port,
      pid: 0,
      notebook: own.notebook,
      owned: true,
      url: own.url,
      terminalId: own.terminalId,
      startedAt: own.startedAt,
      state: 'starting'
    })
  }

  return { rows: [...rows.values()].sort((a, b) => a.port - b.port), keep }
}
