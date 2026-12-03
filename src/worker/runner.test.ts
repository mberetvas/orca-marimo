import { assert, test } from 'orca/testing'
import { nodeRunner } from './runner'

test('nodeRunner returns stdout and exit code, 127 for a missing binary', async () => {
  const ok = await nodeRunner.run('node', ['-e', 'process.stdout.write("hi"); process.exit(3)'])
  assert.deepEqual([ok.code, ok.stdout], [3, 'hi'])
  assert.equal((await nodeRunner.run('definitely-not-a-binary-xyz', [])).code, 127)
})
