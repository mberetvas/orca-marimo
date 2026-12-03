import { assert, afterEach, mockHost, mount, test, type TestPanel } from 'orca/testing'
import { Text } from 'orca'
import { createQuery, errorMessage } from './query'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mountHost = async () => {
  panel = await mount({ default: () => Text({ children: 'ok' }) }, { host: mockHost({}) })
}

test('errorMessage extracts Error.message and stringifies non-errors', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom')
  assert.equal(errorMessage('plain'), 'plain')
  assert.equal(errorMessage(42), '42')
})

test('createQuery transitions through loading, success, and error', async () => {
  await mountHost()
  const q = createQuery<string[]>('test.query.basic', [], { persist: 'memory' })
  assert.deepEqual(q.read(), { data: [], key: null, error: null, loading: false })

  const d1 = deferred<string[]>()
  const p1 = q.run(() => d1.promise)
  assert.deepEqual(q.read(), { data: [], key: null, error: null, loading: true })

  d1.resolve(['a', 'b'])
  const r1 = await p1
  assert.deepEqual(r1, { ok: true, data: ['a', 'b'] })
  assert.deepEqual(q.read(), { data: ['a', 'b'], key: null, error: null, loading: false })

  const r2 = await q.run(async () => {
    throw new Error('failed')
  })
  assert.deepEqual(r2, { ok: false, stale: false })
  assert.deepEqual(q.read(), { data: [], key: null, error: 'failed', loading: false })
})

test('createQuery ignores stale responses (both resolve and reject)', async () => {
  await mountHost()
  const q = createQuery<string>('test.query.stale', '', { persist: 'memory' })

  const first = deferred<string>()
  const second = deferred<string>()
  const p1 = q.run(() => first.promise)
  const p2 = q.run(() => second.promise)

  second.resolve('fresh')
  assert.deepEqual(await p2, { ok: true, data: 'fresh' })
  assert.equal(q.read().data, 'fresh')

  first.resolve('stale')
  assert.deepEqual(await p1, { ok: false, stale: true })
  assert.equal(q.read().data, 'fresh')

  const third = deferred<string>()
  const fourth = deferred<string>()
  const p3 = q.run(() => third.promise)
  const p4 = q.run(() => fourth.promise)

  fourth.resolve('latest')
  await p4
  third.reject(new Error('stale error'))
  assert.deepEqual(await p3, { ok: false, stale: true })
  assert.deepEqual(q.read(), { data: 'latest', key: null, error: null, loading: false })
})

test('createQuery handles keyed scopes, readFor, and keepDataOnReload', async () => {
  await mountHost()
  const q = createQuery<string[]>('test.query.keyed', [], { persist: 'memory' })
  assert.equal(q.readFor('env1'), null)

  await q.run(async () => ['pkg1'], { key: 'env1' })
  assert.deepEqual(q.readFor('env1'), { data: ['pkg1'], key: 'env1', error: null, loading: false })
  assert.equal(q.readFor('env2'), null)

  // Reloading the same key keeps data while loading.
  const sameKey = deferred<string[]>()
  const pSame = q.run(() => sameKey.promise, { key: 'env1' })
  assert.deepEqual(q.readFor('env1'), { data: ['pkg1'], key: 'env1', error: null, loading: true })
  sameKey.resolve(['pkg1', 'pkg2'])
  await pSame

  // Switching key resets data to initial while loading.
  const otherKey = deferred<string[]>()
  const pOther = q.run(() => otherKey.promise, { key: 'env2' })
  assert.equal(q.readFor('env1'), null)
  assert.deepEqual(q.readFor('env2'), { data: [], key: 'env2', error: null, loading: true })
  otherKey.resolve(['pkg3'])
  await pOther
  assert.deepEqual(q.readFor('env2'), { data: ['pkg3'], key: 'env2', error: null, loading: false })
})

test('createQuery reset cancels in-flight requests and markLoading preserves data', async () => {
  await mountHost()
  const q = createQuery<string[]>('test.query.reset', [], { persist: 'memory' })
  await q.run(async () => ['x'], { key: 'k1' })

  q.markLoading()
  assert.deepEqual(q.read(), { data: ['x'], key: 'k1', error: null, loading: true })

  const inflight = deferred<string[]>()
  const p = q.run(() => inflight.promise, { key: 'k1' })
  q.reset()
  assert.deepEqual(q.read(), { data: [], key: null, error: null, loading: false })

  inflight.resolve(['late'])
  assert.deepEqual(await p, { ok: false, stale: true })
  assert.deepEqual(q.read(), { data: [], key: null, error: null, loading: false })
})
