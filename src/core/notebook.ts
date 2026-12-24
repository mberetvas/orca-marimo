import { createHash } from 'node:crypto'
import { isPypiRequirement } from './envs'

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

/** Every `# /// script` block as uv can read it: up to the last `# ///` of the comment lines that follow. */
function reviewBlocks(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/)
  const blocks: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!/^# \/\/\/ script\s*$/.test(lines[i])) continue
    let end = i + 1
    while (end < lines.length && lines[end].startsWith('#')) end++
    let body = lines.slice(i + 1, end)
    const close = body.map((l) => /^# \/\/\/\s*$/.test(l)).lastIndexOf(true)
    if (close !== -1) body = body.slice(0, close)
    blocks.push(body.map((l) => l.replace(/^# ?/, '')).join('\n'))
    i = end - 1
  }
  return blocks
}

interface TomlString {
  value: string
  end: number
}

/** The one-line TOML string at `at`; null when it is not one this parser can read exactly. */
function tomlString(src: string, at: number): TomlString | null {
  const quote = src[at]
  if (src.startsWith(quote.repeat(3), at)) return null
  let value = ''
  for (let i = at + 1; i < src.length && src[i] !== '\n'; i++) {
    if (src[i] === quote) return { value, end: i + 1 }
    if (quote === '"' && src[i] === '\\') {
      // Other escapes (`\u0040` is `@`) would hide what the string really says.
      if (src[i + 1] !== '"' && src[i + 1] !== '\\') return null
      i++
    }
    value += src[i]
  }
  return null
}

/**
 * The value that starts at `at`, up to the end of its line outside every bracket: its text without comments,
 * the strings in it, and whether it could be read to the end.
 */
function tomlValue(src: string, at: number): { raw: string; strings: string[]; end: number; ok: boolean } {
  let raw = ''
  let depth = 0
  const strings: string[] = []
  let i = at
  while (i < src.length) {
    const c = src[i]
    if (c === '\n' && depth <= 0) break
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++
      continue
    }
    if (c === '"' || c === "'") {
      const found = tomlString(src, i)
      if (!found) return { raw: raw + src.slice(i), strings, end: src.length, ok: false }
      strings.push(found.value)
      raw += src.slice(i, found.end)
      i = found.end
      continue
    }
    if (c === '[' || c === '{') depth++
    if (c === ']' || c === '}') depth--
    raw += c
    i++
  }
  return { raw: raw.trim(), strings, end: i, ok: depth === 0 }
}

/** An array of strings and nothing else. */
const STRING_ARRAY = /^\[\s*(?:(?:"(?:\\.|[^"\\])*"|'[^']*')\s*(?:,\s*(?:"(?:\\.|[^"\\])*"|'[^']*')\s*)*,?\s*)?\]$/

const SPEC = '(?:===|==|>=|<=|~=|!=|<|>)\\s*[A-Za-z0-9*+!._-]+'
const SPECS = `${SPEC}(?:\\s*,\\s*${SPEC})*`
const EXTRAS = '\\[\\s*(?:[A-Za-z0-9._-]+(?:\\s*,\\s*[A-Za-z0-9._-]+)*)?\\s*\\]'
const REGISTRY = new RegExp(`^\\s*([A-Za-z0-9._-]+)\\s*(?:${EXTRAS})?\\s*(?:${SPECS}|\\(\\s*${SPECS}\\s*\\))?\\s*$`)

/**
 * Runs of whitespace as one space. The patterns here have `\s*` next to `\s*`: over a long run that backtracks for
 * minutes, and the text comes from a file nobody has reviewed yet.
 */
const oneSpaced = (text: string): string => text.replace(/\s+/g, ' ')

/** A requirement uv takes from the package index: a name, extras, version specifiers and a marker only. */
function isRegistryRequirement(spec: string): boolean {
  const found = REGISTRY.exec(oneSpaced(spec.split(';')[0]))
  // The name check also refuses `x.tar.gz`, which uv reads as a local file.
  return found !== null && isPypiRequirement(found[1])
}

/** `[tool.uv]` settings that only narrow or date the choice among the index's own releases. */
const HARMLESS_UV_KEYS = new Set(['exclude-newer', 'exclude-newer-package', 'resolution', 'prerelease'])
/** marimo tables that only change how a notebook looks. */
const HARMLESS_TABLES = /^tool\.marimo\.(?:display|opengraph)$/

/**
 * The entries of a notebook's inline script metadata (PEP 723) that need a person's eye before a sandbox
 * start: requirements that are not plain registry ones (URL, VCS, path), `[tool.uv]` settings that change
 * where packages come from, and anything this conservative reader cannot classify. Empty when the block only
 * asks the default index for packages, or there is none.
 */
export function outsideIndexEntries(text: string): string[] {
  const entries: string[] = []
  const flag = (table: string, entry: string) =>
    entries.push(`${table === '' ? '' : `[${table}] `}${entry}`.replace(/\s+/g, ' ').trim())

  for (const block of reviewBlocks(text)) {
    let table = ''
    let i = 0
    while (i < block.length) {
      const nl = block.indexOf('\n', i)
      const lineEnd = nl === -1 ? block.length : nl
      const line = block.slice(i, lineEnd).trim()
      if (line === '' || line.startsWith('#')) {
        i = lineEnd + 1
        continue
      }
      const header = /^(\[\[?)\s*([A-Za-z0-9_-]+(?:\s*\.\s*[A-Za-z0-9_-]+)*)\s*(\]\]?)\s*(?:#.*)?$/.exec(line)
      if (header && header[1].length === header[3].length) {
        table = header[2].replace(/\s+/g, '')
        i = lineEnd + 1
        continue
      }
      const pair = /^[ \t]*([A-Za-z0-9_-]+)[ \t]*=[ \t]*/.exec(block.slice(i, lineEnd))
      if (!pair) {
        flag(table, line)
        // An unreadable header: what follows is in an unknown table.
        if (line.startsWith('[')) table = '?'
        i = lineEnd + 1
        continue
      }
      const key = pair[1]
      const value = tomlValue(block, i + pair[0].length)
      i = value.end + 1
      if (!value.ok) {
        flag(table, `${key} = ${value.raw}`)
      } else if (table === '' && key === 'dependencies') {
        if (!STRING_ARRAY.test(oneSpaced(value.raw))) flag(table, `${key} = ${value.raw}`)
        else for (const spec of value.strings) if (!isRegistryRequirement(spec)) flag(table, spec)
      } else if (
        !(table === '' && key === 'requires-python') &&
        !(table === 'tool.uv' && HARMLESS_UV_KEYS.has(key)) &&
        !HARMLESS_TABLES.test(table)
      ) {
        flag(table, `${key} = ${value.raw}`)
      }
    }
  }
  return entries
}

/** How much of one entry, and how many entries, a message shows. */
const MAX_ENTRY_CHARS = 200
const MAX_ENTRIES = 20

/** `outsideIndexEntries` as the lines of a message: one `- entry` each, long ones and long lists cut short. */
export function entryList(entries: string[]): string {
  const shown = entries.slice(0, MAX_ENTRIES).map((e) => `- ${e.length > MAX_ENTRY_CHARS ? `${e.slice(0, MAX_ENTRY_CHARS)}...` : e}`)
  if (entries.length > MAX_ENTRIES) shown.push(`- and ${entries.length - MAX_ENTRIES} more: read the notebook's header`)
  return shown.join('\n')
}
