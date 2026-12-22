import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import type { OrcaWorkerApi } from 'orca/worker'
import { nodeFs, type Fs } from './fs'
import { cacheHit, resolveOrcaBin } from './orca-bin'
import { nodeRunner, type Runner } from './runner'

/** Everything a handler touches outside its own memory, so tests can swap it. */
export interface Deps {
  orca: OrcaWorkerApi
  run: Runner
  fs: Fs
  now(): number
  sleep(ms: number): Promise<void>
  home: string
  /** `process.platform`: `darwin` and `linux` can open the system browser. */
  platform: string
  /** Absolute plugin folder (the worker's cwd is `/`, so never use relative paths). */
  pluginDir: string
  randomToken(): string
  isPortFree(port: number): Promise<boolean>
  /** Absolute path of the `orca` CLI, or null when not found (it is not on the worker's PATH). */
  orcaBin(): Promise<string | null>
}

/** Every address `localhost` or a wildcard listener can take a port on. */
const PROBE_HOSTS = ['127.0.0.1', '::1', '0.0.0.0', '::']
/** Listen errors that say the machine has no such address or family, not that the port is taken. */
const NO_SUCH_ADDRESS = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT', 'EINVAL'])

/** Listens on `host:port` and closes again: null when that worked, else the error code. */
export type TryListen = (port: number, host: string) => Promise<string | null>

const tryListen: TryListen = (port, host) =>
  new Promise((resolve) => {
    const server = createServer()
    server.once('error', (e) => resolve(e.code ?? 'UNKNOWN'))
    // `ipv6Only`: `::` then answers for IPv6 alone, and `0.0.0.0` has its own turn.
    server.listen({ port, host, ipv6Only: host.includes(':') }, () => server.close(() => resolve(null)))
  })

/**
 * Whether no address holds `port`. A browser may resolve `localhost` to `::1`, so a port another program
 * holds there (or on a wildcard) must count as busy, or it would get the access token. The addresses are
 * tried one after the other: at once, the probe's own listeners would collide.
 */
export async function isPortFree(port: number, listen: TryListen = tryListen): Promise<boolean> {
  for (const host of PROBE_HOSTS) {
    const code = await listen(port, host)
    if (code !== null && !NO_SUCH_ADDRESS.has(code)) return false
  }
  return true
}

export function makeDeps(orca: OrcaWorkerApi, pluginDir: string): Deps {
  const home = homedir()
  return {
    orca,
    run: nodeRunner,
    fs: nodeFs,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    home,
    platform: process.platform,
    pluginDir,
    randomToken: () => randomBytes(24).toString('hex'),
    isPortFree: (port) => isPortFree(port),
    orcaBin: cacheHit(() =>
      resolveOrcaBin({
        exists: nodeFs.exists,
        env: process.env.ORCA_BIN,
        execPath: process.execPath,
        home
      })
    )
  }
}
