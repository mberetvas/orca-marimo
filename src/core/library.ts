import { isInside } from './paths'

/** Why `name` cannot be a library notebook, or null. The file becomes `<library>/<name>.py`. */
export function notebookNameError(name: string): string | null {
  if (name === '') return 'Give the notebook a name'
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
    return 'Use letters, digits, - and _, starting with a letter or digit'
  }
  return null
}

/** The file a copy of `src` creates: `destDir/<basename>`. */
export function copyTarget(src: string, destDir: string): string {
  const dir = destDir.length > 1 ? destDir.replace(/\/+$/, '') : destDir
  return `${dir === '/' ? '' : dir}/${src.slice(src.lastIndexOf('/') + 1)}`
}

/** The line a copy plan shows in place of a shell command: nothing runs through a shell. */
export const copyLine = (src: string, dest: string) => `copy ${src} → ${dest}`

/** True when `destDir` is a workspace folder or inside one: writing there writes into a project. */
export const isProjectTarget = (workspacePaths: string[], destDir: string) =>
  workspacePaths.some((root) => isInside(root, destDir))

export const COPY_WARNING = 'Relative data paths and local imports can break after a copy.'
export const PROJECT_WARNING = 'This writes into a project.'
