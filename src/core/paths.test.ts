import { assert, test } from 'orca/testing'
import { defaultPaths, expandHome } from './paths'

test('expands ~ and builds defaults', () => {
  assert.equal(expandHome('~/Orca Marimo/notebooks', '/home/u'), '/home/u/Orca Marimo/notebooks')
  assert.equal(expandHome('/abs', '/home/u'), '/abs')
  assert.deepEqual(defaultPaths('/home/u'), {
    envRoot: '/home/u/.orca-marimo/envs',
    defaultEnv: '/home/u/.orca-marimo/envs/default',
    runDir: '/home/u/.orca-marimo/run',
    emptyDir: '/home/u/.orca-marimo/empty',
    snapshotDir: '/home/u/.orca-marimo/snapshots',
    resultDir: '/home/u/.orca-marimo/results',
    library: '/home/u/Orca Marimo/notebooks'
  })
})
