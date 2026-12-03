import { assert, test } from 'orca/testing'
import { fakeDeps } from './fake-deps'

test('fakeDeps: scripted run records commands, unknown is 127', async () => {
  const d = fakeDeps({ commands: { [`'uv' '--version'`]: { code: 0, stdout: 'uv 0.11.0', stderr: '' } } })
  assert.equal((await d.run.run('uv', ['--version'])).stdout, 'uv 0.11.0')
  assert.equal((await d.run.run('nope', ['a b'])).code, 127)
  assert.deepEqual(d.ran, [`'uv' '--version'`, `'nope' 'a b'`])
})

test('fakeDeps: records the cwd each command ran with', async () => {
  const d = fakeDeps()
  await d.run.run('uv', ['a'], { cwd: '/quiet' })
  await d.run.run('uv', ['b'])
  assert.equal(d.cwds.get(`'uv' 'a'`), '/quiet')
  assert.equal(d.cwds.has(`'uv' 'b'`), true)
  assert.equal(d.cwds.get(`'uv' 'b'`), undefined)
})

test('fakeDeps: in-memory fs implies directories', async () => {
  const d = fakeDeps({ files: { '/a/b/c.py': 'x', '/a/d.py': 'y' } })
  assert.equal(await d.fs.exists('/a/b'), true)
  assert.equal(await d.fs.exists('/a/b/c.py'), true)
  assert.equal(await d.fs.exists('/zz'), false)
  assert.deepEqual(await d.fs.listDir('/a'), [
    { name: 'b', dir: true },
    { name: 'd.py', dir: false }
  ])
  assert.equal(await d.fs.readText('/a/d.py'), 'y')
  assert.equal(await d.fs.readText('/a/d.py', 0), '')
  await d.fs.writeText('/a/e.py', 'z')
  await d.fs.copyFile('/a/e.py', '/a/f.py')
  assert.equal(await d.fs.readText('/a/f.py'), 'z')
  await assert.rejects(d.fs.copyFile('/a/e.py', '/a/f.py'), (e: unknown) => (e as { code?: string }).code === 'EEXIST')
  await d.fs.createText('/a/g.py', 'new')
  assert.equal(await d.fs.readText('/a/g.py'), 'new')
  await assert.rejects(d.fs.createText('/a/g.py', 'again'), (e: unknown) => (e as { code?: string }).code === 'EEXIST')
  assert.equal(await d.fs.readText('/a/g.py'), 'new')
  await d.fs.remove('/a/e.py')
  assert.equal(await d.fs.exists('/a/e.py'), false)
  await d.fs.mkdirp('/new/dir')
  assert.equal(await d.fs.exists('/new/dir'), true)
})

test('fakeDeps: fixed values', async () => {
  const d = fakeDeps()
  assert.equal(d.now(), 1_000_000)
  assert.equal(d.randomToken(), 'tok')
  assert.equal(await d.isPortFree(1), true)
  assert.equal(await d.orcaBin(), '/orca/bin/orca')
  assert.equal(d.pluginDir, '/plugin')
})

test('fakeDeps: listDir of a missing directory throws ENOENT like readdir', async () => {
  const d = fakeDeps({ files: { '/a/b.py': 'x' } })
  await assert.rejects(d.fs.listDir('/zz'), (e: unknown) => (e as { code?: string }).code === 'ENOENT')
  await d.fs.mkdirp('/empty')
  assert.deepEqual(await d.fs.listDir('/empty'), [])
})

test('fakeDeps: records the mode a file or folder was written with and forgets it on remove', async () => {
  const d = fakeDeps()
  await d.fs.mkdirp('/r', 0o700)
  await d.fs.writeText('/r/1.token', 't', 0o600)
  await d.fs.writeText('/r/plain', 'p')
  assert.equal(d.modes.get('/r'), 0o700)
  assert.equal(d.modes.get('/r/1.token'), 0o600)
  assert.equal(d.modes.has('/r/plain'), false)
  await d.fs.remove('/r/1.token')
  assert.equal(d.modes.has('/r/1.token'), false)
})

test('fakeDeps: realpath follows symlinks and `..`, and rejects a missing path', async () => {
  const d = fakeDeps({
    files: { '/r/real/pyvenv.cfg': '', '/out/v/pyvenv.cfg': '' },
    links: { '/r/in': '/r/real', '/r/out': '/out/v' }
  })
  assert.equal(await d.fs.realpath('/r/real'), '/r/real')
  assert.equal(await d.fs.realpath('/r/in'), '/r/real')
  assert.equal(await d.fs.realpath('/r/out/'), '/out/v')
  assert.equal(await d.fs.realpath('/r/real/../out'), '/out/v')
  assert.equal(await d.fs.exists('/r/in/pyvenv.cfg'), true)
  await assert.rejects(d.fs.realpath('/r/nope'), (e: unknown) => (e as { code?: string }).code === 'ENOENT')
  d.links.set('/r/new', '/r/real')
  assert.equal(await d.fs.realpath('/r/new'), '/r/real')
})

test('fakeDeps: isSymlink is true only when the path itself is a link (not for a file under one, nor a missing path)', async () => {
  const d = fakeDeps({ files: { '/r/real/f': '' }, links: { '/r/in': '/r/real' } })
  assert.equal(await d.fs.isSymlink('/r/in'), true)
  assert.equal(await d.fs.isSymlink('/r/in/f'), false)
  assert.equal(await d.fs.isSymlink('/r/real'), false)
  assert.equal(await d.fs.isSymlink('/r/nope'), false)
  assert.equal(await d.fs.isSymlink('/r/in/'), false, 'a trailing slash follows the link, like lstat')
})
