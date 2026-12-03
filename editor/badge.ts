// The "Marimo" view of a .py file: says whether the file is a marimo notebook and, if so, opens it in
// marimo. It only reads the document (never applyEdit). An editor never gets the file's path, so it
// sends the SHA-256 of the text and the worker (`notebook.openByText`) finds the file that has it.
// This frame has no node modules: detection comes from the node-free src/core/detect.ts.
import { isMarimoNotebook } from '../src/core/detect'
import { LONG_REQUEST_MS } from '../src/protocol'

export interface BadgeModel {
  detected: boolean
}

export type ViewState =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'opened'; path: string }
  | { kind: 'candidates'; paths: string[] }
  | { kind: 'none'; skipped: number; truncated: boolean }
  | { kind: 'error'; message: string }

/** What the view asks of the worker; `orca.plugin.request` in the frame, a fake in tests. */
export interface BadgeApi {
  openByText(
    hash: string
  ): Promise<
    { opened: string; skipped: number; truncated: boolean } | { candidates: string[]; skipped: number; truncated: boolean }
  >
  open(path: string): Promise<unknown>
}

/** Starting marimo (30 s) and opening the tab (up to 60 s) both happen inside the request. */
const OPEN_TIMEOUT_MS = LONG_REQUEST_MS

export const frameApi: BadgeApi = {
  openByText: (hash) => orca.plugin.request('notebook.openByText', { hash }, { timeoutMs: OPEN_TIMEOUT_MS }),
  open: (path) => orca.plugin.request('notebook.open', { path, workspaceId: null }, { timeoutMs: OPEN_TIMEOUT_MS })
}

const modelOf = (content: { kind: 'text'; text: string } | { kind: 'bytes' }): BadgeModel => ({
  detected: content.kind === 'text' && isMarimoNotebook(content.text)
})

function currentDocument() {
  const document = orca.document
  if (!document) throw new Error('this file runs as a custom editor')
  return document
}

/** The model of the document Orca holds now. */
export async function readModel(): Promise<BadgeModel> {
  return modelOf((await currentDocument().get()).content)
}

/** Calls `onModel` with the current document, then with each one Orca sends when the file changes. */
export function watchModel(onModel: (model: BadgeModel) => void) {
  return currentDocument().onDidChange((doc) => onModel(modelOf(doc.content)))
}

/** SHA-256 of the UTF-8 text as lowercase hex: the same value as `textHash` in src/core/notebook.ts. */
export async function hashText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

const messageOf = (e: unknown): ViewState => ({
  kind: 'error',
  message: e instanceof Error ? e.message : String((e as { message?: unknown } | null)?.message ?? e)
})

/** "Open in marimo": the file is found by the text Orca holds now (unsaved edits do not match the disk). */
export async function openThis(api: BadgeApi): Promise<ViewState> {
  try {
    const { content } = await currentDocument().get()
    if (content.kind !== 'text') return { kind: 'none', skipped: 0, truncated: false }
    const out = await api.openByText(await hashText(content.text))
    if ('opened' in out) return { kind: 'opened', path: out.opened }
    return out.candidates.length === 0
      ? { kind: 'none', skipped: out.skipped, truncated: out.truncated }
      : { kind: 'candidates', paths: out.candidates }
  } catch (e) {
    return messageOf(e)
  }
}

/** One of several identical notebooks, chosen by the person. */
export async function openCandidate(api: BadgeApi, path: string): Promise<ViewState> {
  try {
    await api.open(path)
    return { kind: 'opened', path }
  } catch (e) {
    return messageOf(e)
  }
}

// ---- the page ----

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string, parent?: HTMLElement) => {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  parent?.append(node)
  return node
}

/** The line under the Open button for a view state. */
export function describe(state: ViewState): string {
  switch (state.kind) {
    case 'opened':
      return `Opened ${state.path}`
    case 'none':
      if (state.truncated) return 'Not found among the first 500 notebooks per folder.'
      return state.skipped > 0
        ? 'No saved notebook with this text was found. Save the file first. Some files could not be read.'
        : 'No saved notebook with this text was found. Save the file first, and open it from a project or the library.'
    case 'candidates':
      return 'Several notebooks have exactly this text. Choose the one to open.'
    case 'error':
      return state.message
    case 'busy':
      return 'Starting marimo...'
    default:
      return ''
  }
}

function render(root: HTMLElement, model: BadgeModel, state: ViewState, act: (run: () => Promise<ViewState>) => void) {
  root.replaceChildren()
  const card = el('div', 'card', undefined, root)
  if (!model.detected) {
    el('h1', 'title muted', 'Not a marimo notebook', card)
    el('p', 'note', 'This file has no top-level `import marimo` and `app = marimo.App(`. Use the Source view to edit it.', card)
    return
  }
  el('h1', 'title', 'Marimo notebook detected', card)
  const open = el('button', 'primary', 'Open in marimo', card)
  open.disabled = state.kind === 'busy'
  open.addEventListener('click', () => act(() => openThis(frameApi)))
  const line = describe(state)
  if (line !== '') el('p', state.kind === 'error' ? 'note danger' : 'note', line, card)
  if (state.kind === 'candidates') {
    const list = el('div', 'list', undefined, card)
    for (const path of state.paths) {
      const button = el('button', 'secondary', path, list)
      button.addEventListener('click', () => act(() => openCandidate(frameApi, path)))
    }
  }
}

/** Draws the view and keeps it in step with the document. */
export function boot(root: HTMLElement) {
  let model: BadgeModel = { detected: false }
  let state: ViewState = { kind: 'idle' }
  const draw = () => render(root, model, state, act)
  const act = (run: () => Promise<ViewState>) => {
    state = { kind: 'busy' }
    draw()
    void run().then((next) => {
      state = next
      draw()
    })
  }
  watchModel((next) => {
    model = next
    draw()
  })
}

// Browser only: the unit tests import this file in Node, where there is no DOM.
if (typeof window !== 'undefined' && typeof window.document !== 'undefined') boot(window.document.body)
