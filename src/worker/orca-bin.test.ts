import { assert, test } from 'orca/testing'
import { cacheHit, orcaBinCandidates, pickOrcaBin, resolveOrcaBin } from './orca-bin'

test('candidates: env, app derived from execPath, then fixed locations (deduped)', () => {
  const c = orcaBinCandidates(
    '/x/orca',
    '/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/node',
    '/home/u'
  )
  assert.deepEqual(c, [
    '/x/orca',
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/home/u/Applications/Orca.app/Contents/Resources/bin/orca',
    '/home/u/my-apps/Orca.app/Contents/Resources/bin/orca'
  ])
})

test('candidates: no env and a plain node execPath add nothing extra', () => {
  const c = orcaBinCandidates(undefined, '/usr/local/bin/node', '/home/u')
  assert.deepEqual(c, [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/home/u/Applications/Orca.app/Contents/Resources/bin/orca',
    '/home/u/my-apps/Orca.app/Contents/Resources/bin/orca'
  ])
})

test('pickOrcaBin returns the first existing candidate, null if none', async () => {
  const seen: string[] = []
  const exists = (hit: string) => async (p: string) => {
    seen.push(p)
    return p === hit
  }
  assert.equal(await pickOrcaBin(['/a', '/b', '/c'], exists('/b')), '/b')
  assert.deepEqual(seen, ['/a', '/b'])
  assert.equal(await pickOrcaBin(['/a'], async () => false), null)
})

test('resolveOrcaBin wires env, execPath and home into the pick', async () => {
  const found = await resolveOrcaBin({
    exists: async (p) => p === '/home/u/my-apps/Orca.app/Contents/Resources/bin/orca',
    env: undefined,
    execPath: '/usr/local/bin/node',
    home: '/home/u'
  })
  assert.equal(found, '/home/u/my-apps/Orca.app/Contents/Resources/bin/orca')
})

test('cacheHit caches a hit but retries a miss', async () => {
  let calls = 0
  const answers = [null, '/orca', '/other']
  const get = cacheHit(async () => answers[calls++] ?? null)
  assert.equal(await get(), null)
  assert.equal(await get(), '/orca')
  assert.equal(await get(), '/orca')
  assert.equal(calls, 2)
})
