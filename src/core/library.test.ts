import { assert, test } from 'orca/testing'
import { copyLine, copyTarget, isProjectTarget, notebookNameError } from './library'
import { isInside } from './paths'

test('notebookNameError accepts plain names and refuses spaces, paths and empty names', () => {
  assert.equal(notebookNameError('etl_2026'), null)
  assert.equal(notebookNameError('a'), null)
  assert.equal(notebookNameError('My-Nb_1'), null)
  for (const bad of ['my nb', '../x', 'a/b', '', '-x', '_x', '.hidden', 'a.py', 'x\n', 'a\u0000b']) {
    assert.notEqual(notebookNameError(bad), null, JSON.stringify(bad))
  }
})

test('copyTarget is destDir/<basename>, with or without a trailing slash', () => {
  assert.equal(copyTarget('/p/sub/a.py', '/lib'), '/lib/a.py')
  assert.equal(copyTarget('/p/a.py', '/lib/'), '/lib/a.py')
  assert.equal(copyTarget('/p/a.py', '/'), '/a.py')
  assert.equal(copyTarget('/p/a.py', '/My Lib'), '/My Lib/a.py')
})

test('copyLine shows source and target with an arrow', () => {
  assert.equal(copyLine('/a/x.py', '/b/x.py'), 'copy /a/x.py → /b/x.py')
})

test('isInside and isProjectTarget: the folder itself and anything under it, not a name prefix', () => {
  assert.equal(isInside('/w', '/w'), true)
  assert.equal(isInside('/w', '/w/sub'), true)
  assert.equal(isInside('/w/', '/w/sub'), true)
  assert.equal(isInside('/w', '/w2'), false)
  assert.equal(isProjectTarget(['/a', '/w'], '/w/notebooks'), true)
  assert.equal(isProjectTarget(['/a', '/w'], '/lib'), false)
  assert.equal(isProjectTarget([], '/lib'), false)
})
