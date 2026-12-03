import { assert, test } from 'orca/testing'
import type { NotebookInfo } from '../protocol'
import { compareVersions, notebooksOlderThan } from './versions'

test('compareVersions compares numeric dot parts', () => {
  assert.equal(compareVersions('0.25.1', '0.25.2'), -1)
  assert.equal(compareVersions('0.25.2', '0.25.1'), 1)
  assert.equal(compareVersions('0.26.0', '0.26.0'), 0)
  assert.equal(compareVersions('1.10', '1.9'), 1)
  assert.equal(compareVersions('2.0', '10.0'), -1)
})

test('compareVersions: a missing trailing part counts as zero', () => {
  assert.equal(compareVersions('1.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.0', '1.0.1'), -1)
  assert.equal(compareVersions('1.2.0.0', '1.2'), 0)
})

test('compareVersions: a pre-release sorts before its release', () => {
  assert.equal(compareVersions('0.26.0', '0.26.0rc1'), 1)
  assert.equal(compareVersions('0.26.0rc1', '0.26.0'), -1)
  assert.equal(compareVersions('1.0a1', '1.0'), -1)
  assert.equal(compareVersions('1.0.dev3', '1.0'), -1)
  assert.equal(compareVersions('0.26.0rc1', '0.25.9'), 1)
})

test('compareVersions orders pre-releases of one release: dev, alpha, beta, rc, then the number', () => {
  assert.equal(compareVersions('1.0.dev1', '1.0a1'), -1)
  assert.equal(compareVersions('1.0a2', '1.0b1'), -1)
  assert.equal(compareVersions('1.0b2', '1.0rc1'), -1)
  assert.equal(compareVersions('1.0rc1', '1.0rc2'), -1)
  assert.equal(compareVersions('1.0rc10', '1.0rc9'), 1)
  assert.equal(compareVersions('1.0rc1', '1.0rc1'), 0)
})

test('compareVersions: a post-release or local version sorts after its release', () => {
  assert.equal(compareVersions('1.0.post1', '1.0'), 1)
  assert.equal(compareVersions('1.0+local', '1.0'), 1)
  assert.equal(compareVersions('1.0', '1.0.post1'), -1)
})

const nb = (path: string, generatedWith: string | null): NotebookInfo => ({
  path,
  workspaceId: 'w1',
  workspaceName: 'main',
  projectName: 'proj',
  source: 'project',
  generatedWith,
  hasInlineDeps: false
})

test('notebooksOlderThan keeps the notebooks made with an older marimo', () => {
  const list = [nb('/a.py', '0.25.2'), nb('/b.py', '0.25.1'), nb('/c.py', '0.24.0')]
  assert.deepEqual(
    notebooksOlderThan(list, '0.25.2').map((n) => n.path),
    ['/b.py', '/c.py']
  )
})

test('notebooksOlderThan counts a notebook with no recorded version as older, and a newer one as not', () => {
  const list = [nb('/none.py', null), nb('/new.py', '0.30.0'), nb('/rc.py', '0.26.0rc1')]
  assert.deepEqual(
    notebooksOlderThan(list, '0.26.0').map((n) => n.path),
    ['/none.py', '/rc.py']
  )
  assert.deepEqual(notebooksOlderThan([], '0.26.0'), [])
})
