import { assert, mockEditorHost, test } from 'orca/testing'
import { textHash } from '../src/core/notebook'
import { NB } from '../src/core/test-fixtures'
import { describe, hashText, openCandidate, openThis, readModel, watchModel, type BadgeApi, type ViewState } from './badge'

test('a marimo notebook is detected, other Python is not', async () => {
  const host = mockEditorHost({ text: NB })
  assert.deepEqual(await readModel(), { detected: true })
  host.dispose()

  const other = mockEditorHost({ text: 'print(1)\n' })
  assert.deepEqual(await readModel(), { detected: false })
  other.dispose()
})

test('a bytes document is never detected', async () => {
  const host = mockEditorHost({ bytes: new TextEncoder().encode(NB) } as never)
  assert.deepEqual(await readModel(), { detected: false })
  host.dispose()
})

test('the model follows an outside change of the file', async () => {
  const host = mockEditorHost({ text: 'print(1)\n' })
  const seen: boolean[] = []
  const sub = watchModel((m) => seen.push(m.detected))
  await host.flush().catch(() => {})
  host.replace(NB)
  await host.flush().catch(() => {})
  assert.equal(seen[0], false, 'the current document is replayed first')
  assert.equal(seen[seen.length - 1], true)
  sub.dispose()
  host.dispose()
})

test('the view only reads: it never applies an edit', async () => {
  const host = mockEditorHost({ text: NB })
  await readModel()
  await openThis({ openByText: async () => ({ candidates: [], skipped: 0, truncated: false }), open: async () => ({}) })
  assert.deepEqual(host.edits, [])
  host.dispose()
})

test('hashText equals the worker textHash, ASCII or not', async () => {
  for (const text of ['', 'abc', NB, 'naïve café\n', '日本語のノート\n', 'emoji 🎉 and é and \r\n mixed\r\n', '\u{10FFFF}']) {
    assert.equal(await hashText(text), textHash(text), JSON.stringify(text))
  }
})

const fakeApi = (over: Partial<BadgeApi> = {}): BadgeApi & { hashes: string[]; opened: string[] } => {
  const hashes: string[] = []
  const opened: string[] = []
  return {
    hashes,
    opened,
    openByText: async (hash) => {
      hashes.push(hash)
      return { candidates: [], skipped: 0, truncated: false }
    },
    open: async (path) => {
      opened.push(path)
      return {}
    },
    ...over
  }
}

test('openThis sends the hash of the text Orca holds now', async () => {
  const host = mockEditorHost({ text: NB })
  const api = fakeApi({ openByText: async (h) => (api.hashes.push(h), { opened: '/w/a.py', skipped: 0, truncated: false }) })
  const state = await openThis(api)
  assert.deepEqual(api.hashes, [textHash(NB)])
  assert.deepEqual(state, { kind: 'opened', path: '/w/a.py' } satisfies ViewState)
  host.dispose()
})

test('openThis lists several candidates, and none means the file was not found on disk', async () => {
  const host = mockEditorHost({ text: NB })
  assert.deepEqual(await openThis(fakeApi({ openByText: async () => ({ candidates: ['/a.py', '/b.py'], skipped: 0, truncated: false }) })), {
    kind: 'candidates',
    paths: ['/a.py', '/b.py']
  })
  assert.deepEqual(await openThis(fakeApi()), { kind: 'none', skipped: 0, truncated: false })
  host.dispose()
})

test('openThis shows a failed request as an error with its message', async () => {
  const host = mockEditorHost({ text: NB })
  const state = await openThis(
    fakeApi({
      openByText: async () => {
        throw new Error('Focus a workspace first')
      }
    })
  )
  assert.deepEqual(state, { kind: 'error', message: 'Focus a workspace first' })
  host.dispose()
})

test('a candidate button opens that path through notebook.open', async () => {
  const api = fakeApi()
  assert.deepEqual(await openCandidate(api, '/b.py'), { kind: 'opened', path: '/b.py' })
  assert.deepEqual(api.opened, ['/b.py'])
  const failing = fakeApi({
    open: async () => {
      throw new Error('boom')
    }
  })
  assert.deepEqual(await openCandidate(failing, '/b.py'), { kind: 'error', message: 'boom' })
})

test('a search that was cut short says so instead of asking to save first', async () => {
  const host = mockEditorHost({ text: NB })
  const state = await openThis(fakeApi({ openByText: async () => ({ candidates: [], skipped: 0, truncated: true }) }))
  assert.deepEqual(state, { kind: 'none', skipped: 0, truncated: true })
  assert.equal(describe(state), 'Not found among the first 500 notebooks per folder.')
  assert.ok(describe({ kind: 'none', skipped: 0, truncated: false }).includes('Save the file first'))
  host.dispose()
})

test('an inline_deps_review refusal reaches the view with its line breaks and pointer to the panel', async () => {
  const host = mockEditorHost({ text: NB })
  const message = 'a.py was not opened: ...\n- x @ https://attacker.example/x\nOnly if you trust this file, confirm it in the Marimo panel.'
  const refuse = async () => {
    throw Object.assign(new Error(message), { code: 'inline_deps_review' })
  }
  for (const state of [await openThis(fakeApi({ openByText: refuse })), await openCandidate(fakeApi({ open: refuse }), '/a.py')]) {
    assert.deepEqual(state, { kind: 'error', message })
    assert.equal(describe(state), message)
  }
  host.dispose()
})
