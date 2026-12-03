import { assert, test } from 'orca/testing'
import { breakWarning, heldBackLabels, parseConstraints, unverifiableWarning } from './constraints'

const CONFLICT = {
  package: 'pymdown-extensions',
  to: '13.1.2',
  dependent: 'marimo',
  requires: '>=10.21.2,<12',
  violated: '<12'
}

test('parseConstraints reads the helper output', () => {
  const unverifiable = { package: 'x', to: '1', dependent: 'a', requires: '===1' }
  assert.deepEqual(parseConstraints(JSON.stringify({ conflicts: [CONFLICT], unverifiable: [unverifiable] })), {
    conflicts: [CONFLICT],
    unverifiable: [{ ...unverifiable, violated: '===1' }]
  })
})

test('parseConstraints falls back to the whole requirement when the helper names no violated part', () => {
  const { violated: _, ...bare } = CONFLICT
  assert.deepEqual(parseConstraints(JSON.stringify({ conflicts: [bare], unverifiable: [] })).conflicts[0].violated, '>=10.21.2,<12')
})

test('parseConstraints refuses text that is not the helper output', () => {
  for (const bad of ['', 'nope', '[]', '{}', '{"conflicts":1,"unverifiable":[]}', '{"conflicts":[{"package":1}],"unverifiable":[]}']) {
    assert.throws(() => parseConstraints(bad))
  }
})

test('the warnings name the dependent and what it needs', () => {
  assert.equal(breakWarning(CONFLICT), 'Breaks marimo (needs pymdown-extensions>=10.21.2,<12)')
  assert.equal(
    unverifiableWarning({ package: 'x', to: '1', dependent: 'a', requires: '===1', violated: '===1' }),
    "Could not check a's requirement x===1"
  )
})

test('a distribution whose metadata cannot be read gets its own warning, naming it', () => {
  const out = parseConstraints(
    JSON.stringify({
      conflicts: [],
      unverifiable: [{ package: '', to: '', dependent: 'broken-1.0', requires: '', reason: 'its metadata is unreadable' }]
    })
  )
  assert.equal(out.unverifiable[0].reason, 'its metadata is unreadable')
  assert.equal(unverifiableWarning(out.unverifiable[0]), 'Could not check broken-1.0: its metadata is unreadable')
})

test('heldBackLabels groups the dependents that stop each package, by normalized package name', () => {
  const labels = heldBackLabels([
    CONFLICT,
    { ...CONFLICT, dependent: 'other', violated: '<13' },
    { package: 'Polars', to: '2', dependent: 'a', requires: '<2', violated: '<2' }
  ])
  assert.deepEqual([...labels], [
    ['pymdown-extensions', 'marimo (<12), other (<13)'],
    ['polars', 'a (<2)']
  ])
})
