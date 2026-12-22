import { assert, test } from 'orca/testing'
import { fakeDeps } from '../worker/fake-deps'
import { NB } from './test-fixtures'
import { findNotebooks } from './scan'

test('scan skips heavy and hidden dirs', async () => {
  const deps = fakeDeps({
    files: {
      '/w/a.py': NB,
      '/w/.venv/x.py': NB,
      '/w/node_modules/y.py': NB,
      '/w/.git/z.py': NB,
      '/w/__pycache__/q.py': NB,
      '/w/sub/b.py': NB,
      '/w/plain.py': 'print(1)',
      '/w/readme.md': NB
    }
  })
  assert.deepEqual(await findNotebooks(deps.fs, '/w'), ['/w/a.py', '/w/sub/b.py'])
})

test('scan stops at the limit and returns sorted paths', async () => {
  const files: Record<string, string> = {}
  for (const n of ['c', 'a', 'b', 'd']) files[`/w/${n}.py`] = NB
  const deps = fakeDeps({ files })
  assert.deepEqual(await findNotebooks(deps.fs, '/w', 2), ['/w/a.py', '/w/b.py'])
})

test('scan reads at most 1 MiB per file', async () => {
  const deps = fakeDeps({ files: { '/w/big.py': NB + '#'.repeat(2 * 1024 * 1024) } })
  const asked: (number | undefined)[] = []
  const readText = deps.fs.readText
  deps.fs.readText = (p, max) => (asked.push(max), readText(p, max))
  assert.deepEqual(await findNotebooks(deps.fs, '/w'), ['/w/big.py'])
  assert.deepEqual(asked, [1024 * 1024])
})

test('scan tolerates a root that does not exist', async () => {
  const deps = fakeDeps({ files: { '/w/a.py': NB } })
  assert.deepEqual(await findNotebooks(deps.fs, '/gone'), [])
})

test('scan skips an unreadable file and keeps going', async () => {
  const deps = fakeDeps({ files: { '/w/a.py': NB, '/w/b.py': NB } })
  const readText = deps.fs.readText
  deps.fs.readText = (p, max) => (p === '/w/a.py' ? Promise.reject(new Error('EACCES')) : readText(p, max))
  assert.deepEqual(await findNotebooks(deps.fs, '/w'), ['/w/b.py'])
})

test('scan never lists installed packages: virtualenvs by pyvenv.cfg, and site-packages anywhere', async () => {
  const deps = fakeDeps({
    files: {
      '/w/venv/pyvenv.cfg': '',
      '/w/venv/lib/python3.12/site-packages/marimo/_tutorials/intro.py': NB,
      '/w/sub/my-env/pyvenv.cfg': '',
      '/w/sub/my-env/bin/tool.py': NB,
      '/w/conda/lib/python3.12/site-packages/t.py': NB,
      '/w/deb/dist-packages/t.py': NB,
      '/w/env/a.py': NB
    }
  })
  assert.deepEqual(await findNotebooks(deps.fs, '/w'), ['/w/env/a.py'])
})

test('scan still walks a root that is itself a virtualenv', async () => {
  const deps = fakeDeps({
    files: { '/w/pyvenv.cfg': '', '/w/a.py': NB, '/w/lib/python3.12/site-packages/t.py': NB }
  })
  assert.deepEqual(await findNotebooks(deps.fs, '/w'), ['/w/a.py'])
})
