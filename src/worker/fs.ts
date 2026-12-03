import * as fsp from 'node:fs/promises'

export interface Fs {
  readText(path: string, maxBytes?: number): Promise<string>
  exists(path: string): Promise<boolean>
  listDir(path: string): Promise<{ name: string; dir: boolean }[]>
  writeText(path: string, text: string, mode?: number): Promise<void>
  /** Creates a new file; rejects with code `EEXIST` rather than replace an existing one. */
  createText(path: string, text: string): Promise<void>
  mkdirp(path: string, mode?: number): Promise<void>
  /** Copies a file; rejects with code `EEXIST` rather than replace an existing `dest`. */
  copyFile(src: string, dest: string): Promise<void>
  remove(path: string): Promise<void>
  /** The path with every symlink and `.`/`..` resolved; rejects (code `ENOENT`) when it does not exist. */
  realpath(path: string): Promise<string>
  /** True when the path itself (its last component) is a symlink, whatever it points at; false when it does not exist. */
  isSymlink(path: string): Promise<boolean>
}

export const nodeFs: Fs = {
  async readText(path, maxBytes) {
    if (maxBytes === undefined) return fsp.readFile(path, 'utf8')
    const handle = await fsp.open(path, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close()
    }
  },
  async exists(path) {
    try {
      await fsp.access(path)
      return true
    } catch {
      return false
    }
  },
  async listDir(path) {
    const entries = await fsp.readdir(path, { withFileTypes: true })
    return entries.map((e) => ({ name: e.name, dir: e.isDirectory() }))
  },
  async writeText(path, text, mode) {
    await fsp.writeFile(path, text, { encoding: 'utf8', mode })
    // `mode` only applies when the file is created, so tighten (or set) one that already existed.
    if (mode !== undefined) await fsp.chmod(path, mode)
  },
  async createText(path, text) {
    await fsp.writeFile(path, text, { encoding: 'utf8', flag: 'wx' })
  },
  async mkdirp(path, mode) {
    await fsp.mkdir(path, { recursive: true, mode })
    // `mode` only applies to a folder mkdir creates: tighten (or set) one that already existed.
    if (mode !== undefined) await fsp.chmod(path, mode)
  },
  async copyFile(src, dest) {
    await fsp.copyFile(src, dest, fsp.constants.COPYFILE_EXCL)
  },
  async remove(path) {
    await fsp.rm(path, { recursive: true, force: true })
  },
  async realpath(path) {
    return fsp.realpath(path)
  },
  async isSymlink(path) {
    try {
      return (await fsp.lstat(path)).isSymbolicLink()
    } catch {
      return false
    }
  }
}
