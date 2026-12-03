// Node-free on purpose: the notebook badge editor (editor/badge.ts) imports this file by relative
// path, and an editor frame has no node modules.

/** True only for a real marimo notebook: a top-level `import marimo` and `app = marimo.App(`. */
export function isMarimoNotebook(text: string): boolean {
  return /^import marimo\b/m.test(text) && /^app\s*=\s*marimo\.App\(/m.test(text)
}
