import type { OrcaWorkerApi } from 'orca/worker'
import { joinCommand } from '../core/shell'
import type { Deps } from './deps'
import type { Fs } from './fs'
import type { RunResult } from './runner'

export type FakeDeps = Deps & {
  ran: string[]
  modes: Map<string, number>
  cwds: Map<string, string | undefined>
  /** The symlinks `realpath` and `exists` follow; tests may add one later (a folder swapped for a link). */
  links: Map<string, string>
}

/** In-memory Deps for handler tests; see Task 2 in the plan. */
export function fakeDeps(
  opts: {
    orca?: OrcaWorkerApi
    files?: Record<string, string>
    /** Symlinks: absolute link path -> absolute target. `realpath` and `exists` follow them. */
    links?: Record<string, string>
    commands?: Record<string, RunResult>
    overrides?: Partial<Deps>
  } = {}
): FakeDeps {
  const files = new Map(Object.entries(opts.files ?? {}))
  const dirs = new Set<string>()
  const links = new Map(Object.entries(opts.links ?? {}))
  const ran: string[] = []
  /** The `cwd` each command (by its joined key) was last run with; undefined when it was given none. */
  const cwds = new Map<string, string | undefined>()
  /** The mode each file or folder was last written with (when one was given). */
  const modes = new Map<string, number>()

  const isDir = (p: string) => {
    if (dirs.has(p)) return true
    const prefix = p.endsWith('/') ? p : `${p}/`
    for (const f of files.keys()) if (f.startsWith(prefix)) return true
    for (const d of dirs) if (d.startsWith(prefix)) return true
    return false
  }

  /** Resolves `.`, `..` and the links, component by component; no existence check. */
  const resolve = (path: string): string => {
    const todo = path.split('/').filter((p) => p !== '' && p !== '.')
    const out: string[] = []
    for (let hops = 0; todo.length > 0; ) {
      const part = todo.shift()!
      if (part === '..') {
        out.pop()
        continue
      }
      out.push(part)
      const target = links.get(`/${out.join('/')}`)
      if (target !== undefined) {
        if (++hops > 40) throw Object.assign(new Error(`ELOOP: ${path}`), { code: 'ELOOP' })
        out.length = 0
        todo.unshift(...target.split('/').filter((p) => p !== '' && p !== '.'))
      }
    }
    return `/${out.join('/')}`
  }

  const fs: Fs = {
    async readText(path, maxBytes) {
      const text = files.get(path)
      if (text === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return maxBytes === undefined ? text : text.slice(0, maxBytes)
    },
    async exists(path) {
      const real = links.size > 0 ? resolve(path) : path
      return files.has(real) || isDir(real)
    },
    async listDir(path) {
      if (!isDir(path)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      const prefix = path.endsWith('/') ? path : `${path}/`
      const seen = new Map<string, boolean>()
      for (const p of [...files.keys(), ...dirs]) {
        if (!p.startsWith(prefix) || p === path) continue
        const rest = p.slice(prefix.length)
        const slash = rest.indexOf('/')
        const name = slash === -1 ? rest : rest.slice(0, slash)
        const dir = slash !== -1 || (dirs.has(p) && !files.has(p))
        seen.set(name, (seen.get(name) ?? false) || dir)
      }
      return [...seen].map(([name, dir]) => ({ name, dir })).sort((a, b) => a.name.localeCompare(b.name))
    },
    async writeText(path, text, mode) {
      files.set(path, text)
      if (mode !== undefined) modes.set(path, mode)
    },
    async createText(path, text) {
      if (files.has(path) || isDir(path)) throw Object.assign(new Error(`EEXIST: ${path}`), { code: 'EEXIST' })
      files.set(path, text)
    },
    async mkdirp(path, mode) {
      dirs.add(path)
      if (mode !== undefined) modes.set(path, mode)
    },
    async copyFile(src, dest) {
      const text = await fs.readText(src)
      if (await fs.exists(dest)) throw Object.assign(new Error(`EEXIST: ${dest}`), { code: 'EEXIST' })
      files.set(dest, text)
    },
    async remove(path) {
      modes.delete(path)
      files.delete(path)
      dirs.delete(path)
      const prefix = `${path}/`
      for (const f of [...files.keys()]) if (f.startsWith(prefix)) files.delete(f)
      for (const d of [...dirs]) if (d.startsWith(prefix)) dirs.delete(d)
    },
    async isSymlink(path) {
      return links.has(path)
    },
    async realpath(path) {
      const real = resolve(path)
      if (!files.has(real) && !isDir(real)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' })
      return real
    }
  }

  const deps: FakeDeps = {
    orca: opts.orca as OrcaWorkerApi,
    run: {
      async run(cmd, args, o) {
        const key = joinCommand([cmd, ...args])
        ran.push(key)
        cwds.set(key, o?.cwd)
        return opts.commands?.[key] ?? { code: 127, stdout: '', stderr: `${cmd}: command not found` }
      }
    },
    fs,
    now: () => 1_000_000,
    sleep: async () => {},
    home: '/home/u',
    platform: 'darwin',
    pluginDir: '/plugin',
    randomToken: () => 'tok',
    isPortFree: async () => true,
    orcaBin: async () => '/orca/bin/orca',
    ran,
    modes,
    cwds,
    links,
    ...opts.overrides
  }
  return deps
}

/** Plays the end of a confirmed plan's terminal command: `words` is what it wrote to its result file. */
export async function finishRun(deps: Deps, id: string, words: string[], removes?: string): Promise<void> {
  if (removes !== undefined) await deps.fs.remove(removes)
  await deps.fs.writeText(`${deps.home}/.orca-marimo/results/${id}`, words.map((w) => `${w}\n`).join(''))
}
