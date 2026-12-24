import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { assert, test } from 'orca/testing'
import { nodeRunner } from '../worker/runner'
import { readOutcome, recordedCommand } from './plan-record'

test('recordedCommand appends one word per step and one for a failure', () => {
  assert.equal(
    recordedCommand(['a', 'b'], '/r/x y'),
    "a && echo done >> '/r/x y' && b && echo done >> '/r/x y' || echo failed >> '/r/x y'"
  )
})

test('readOutcome: running, ok, and which step failed', () => {
  assert.deepEqual(readOutcome('', 2), { state: 'running' })
  assert.deepEqual(readOutcome('done\n', 2), { state: 'running' })
  assert.deepEqual(readOutcome('done\ndone\n', 2), { state: 'ok' })
  assert.deepEqual(readOutcome('failed\n', 2), { state: 'failed', step: 1 })
  assert.deepEqual(readOutcome('done\nfailed\n', 2), { state: 'failed', step: 2 })
  assert.deepEqual(readOutcome('do', 1), { state: 'running' }, 'a half-written word is not an answer')
})

test('a real sh reports each outcome', async () => {
  const dir = await mkdtemp(`${tmpdir()}/plan-`)
  try {
    const cases: [string[], unknown][] = [
      [['true', 'true'], { state: 'ok' }],
      [['true', 'false'], { state: 'failed', step: 2 }],
      [['false', 'true'], { state: 'failed', step: 1 }]
    ]
    for (const [i, [commands, want]] of cases.entries()) {
      const file = `${dir}/it's ${i}`
      await nodeRunner.run('/bin/sh', ['-c', recordedCommand(commands, file)])
      assert.deepEqual(readOutcome(await readFile(file, 'utf8'), 2), want)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
