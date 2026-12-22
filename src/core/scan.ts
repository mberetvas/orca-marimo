import type { Fs } from '../worker/fs'
import { isMarimoNotebook } from './notebook'

const MAX_FILE_BYTES = 1024 * 1024
// `site-packages` / `dist-packages` hold installed packages, some of which ship notebooks (marimo's tutorials).
const SKIP_DIRS = new Set(['node_modules', '__pycache__', 'site-packages', 'dist-packages'])

/** Marimo notebook paths under `root` (`.py` only; dot-folders, heavy dirs and virtualenvs skipped), sorted.
 *  A folder below `root` with a `pyvenv.cfg` is a virtualenv, whatever it is named; `root` itself is always
 *  walked, so a project that is also a venv keeps its notebooks.
 *  A folder or file that cannot be read is skipped, not fatal: a workspace may be gone. */
export async function findNotebooks(fs: Fs, root: string, limit = 500): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    let entries: { name: string; dir: boolean }[]
    try {
      entries = await fs.listDir(dir)
    } catch {
      return
    }
    if (dir !== root && entries.some((e) => !e.dir && e.name === 'pyvenv.cfg')) return
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (found.length >= limit) return
      const path = `${dir.endsWith('/') ? dir : `${dir}/`}${entry.name}`
      if (entry.dir) {
        if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue
        await walk(path)
      } else if (entry.name.endsWith('.py')) {
        try {
          if (isMarimoNotebook(await fs.readText(path, MAX_FILE_BYTES))) found.push(path)
        } catch {
          // unreadable file: not a notebook we can list
        }
      }
    }
  }
  await walk(root)
  return found.sort()
}
