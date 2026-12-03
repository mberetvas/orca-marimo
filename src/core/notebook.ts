import { createHash } from 'node:crypto'

// Lives in ./detect so the editor frame can import it without node:crypto; re-exported for existing imports.
export { isMarimoNotebook } from './detect'

export function parseNotebookMeta(text: string): { generatedWith: string | null; hasInlineDeps: boolean } {
  const generated = /^__generated_with\s*=\s*["']([^"']+)["']/m.exec(text)
  return {
    generatedWith: generated ? generated[1] : null,
    hasInlineDeps: /^# \/\/\/ script[ \t]*\r?$/m.test(text)
  }
}

/** The text of the `# /// script` block (PEP 723) with each `# ` prefix removed, or null without one. */
function scriptBlock(text: string): string | null {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((l) => /^# \/\/\/ script[ \t]*$/.test(l))
  if (start === -1) return null
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^# \/\/\/[ \t]*$/.test(line)) return body.join('\n')
    if (!line.startsWith('#')) return null // the block ended without its closing line
    body.push(line.replace(/^# ?/, ''))
  }
  return null
}

/**
 * The package names in the notebook's inline `dependencies = [...]` (PEP 723), as written but
 * without extras, version specifiers or markers. Empty without a closed `# /// script` block.
 */
export function inlineDependencies(text: string): string[] {
  const block = scriptBlock(text)
  if (block === null) return []
  const start = /^dependencies\s*=\s*\[/m.exec(block)
  if (!start) return []
  const names: string[] = []
  let i = start.index + start[0].length
  while (i < block.length) {
    const c = block[i]
    if (c === ']') break
    if (c === '#') {
      while (i < block.length && block[i] !== '\n') i++
    } else if (c === '"' || c === "'") {
      const end = block.indexOf(c, i + 1)
      if (end === -1) break
      const name = /^\s*([A-Za-z0-9._-]+)/.exec(block.slice(i + 1, end))
      if (name) names.push(name[1])
      i = end
    }
    i++
  }
  return names
}

/** SHA-256 hex of the UTF-8 text; the Task 14 conflict check compares against it. */
export function textHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
