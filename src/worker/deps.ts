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
    isPortFree: (port) =>
      new Promise((resolve) => {
        const server = createServer()
        server.once('error', () => resolve(false))
        server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
      }),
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
