import { chmod, mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { nodeFs } from './fs'
import { makeDeps } from './deps'

const srcDir = fileURLToPath(new URL('..', import.meta.url))

test('nodeFs reads, truncates, lists and checks existence (read-only on real files)', async () => {
  const file = `${srcDir}core/shell.ts`
  const full = await nodeFs.readText(file)
  assert.ok(full.includes('shellQuote'))
  assert.equal(await nodeFs.readText(file, 5), full.slice(0, 5))
  assert.equal(await nodeFs.exists(file), true)
  assert.equal(await nodeFs.exists(`${srcDir}nope`), false)
  const entries = await nodeFs.listDir(`${srcDir}core`)
  assert.deepEqual(entries.find((e) => e.name === 'shell.ts'), { name: 'shell.ts', dir: false })
  assert.deepEqual((await nodeFs.listDir(srcDir)).find((e) => e.name === 'core'), { name: 'core', dir: true })
})

test('makeDeps: 48-hex token, pluginDir passed through, isPortFree answers a boolean', async () => {
  const deps = makeDeps({} as never, '/plugin')
  assert.match(deps.randomToken(), /^[0-9a-f]{48}$/)
  assert.equal(deps.pluginDir, '/plugin')
  assert.equal(typeof (await deps.isPortFree(0)), 'boolean')
})

test('nodeFs.writeText applies the mode to a new file and to one that already exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-marimo-fs-'))
  try {
    const file = `${dir}/2718.token`
    await nodeFs.writeText(file, 'a', 0o600)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    // `mode` only applies on create, so a looser file left by an earlier run must be tightened.
    await chmod(file, 0o644)
    await nodeFs.writeText(file, 'b', 0o600)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(await nodeFs.readText(file), 'b')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nodeFs.copyFile copies a file and refuses to replace an existing one (EEXIST)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-marimo-fs-'))
  try {
    await nodeFs.writeText(`${dir}/a.py`, 'one')
    await nodeFs.copyFile(`${dir}/a.py`, `${dir}/b.py`)
    assert.equal(await nodeFs.readText(`${dir}/b.py`), 'one')
    await nodeFs.writeText(`${dir}/a.py`, 'two')
    await assert.rejects(nodeFs.copyFile(`${dir}/a.py`, `${dir}/b.py`), (e: unknown) => (e as { code?: string }).code === 'EEXIST')
    assert.equal(await nodeFs.readText(`${dir}/b.py`), 'one', 'the existing file is untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nodeFs.createText creates a file and refuses to replace an existing one (EEXIST)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-marimo-fs-'))
  try {
    await nodeFs.createText(`${dir}/n.py`, 'one')
    assert.equal(await nodeFs.readText(`${dir}/n.py`), 'one')
    await assert.rejects(nodeFs.createText(`${dir}/n.py`, 'two'), (e: unknown) => (e as { code?: string }).code === 'EEXIST')
    assert.equal(await nodeFs.readText(`${dir}/n.py`), 'one', 'the existing file is untouched')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nodeFs.mkdirp tightens an existing folder to the mode it is given', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-marimo-fs-'))
  try {
    const run = `${dir}/run`
    await nodeFs.mkdirp(run)
    await chmod(run, 0o755)
    await nodeFs.mkdirp(run, 0o700)
    assert.equal((await stat(run)).mode & 0o777, 0o700)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nodeFs.realpath resolves a symlink (in a temp folder of its own) and rejects a missing path', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orca-marimo-fs-')))
  try {
    await mkdir(`${dir}/real`)
    await symlink(`${dir}/real`, `${dir}/link`)
    assert.equal(await nodeFs.realpath(`${dir}/link`), `${dir}/real`)
    assert.equal(await nodeFs.realpath(`${dir}/real/../link`), `${dir}/real`)
    await assert.rejects(nodeFs.realpath(`${dir}/nope`), (e: unknown) => (e as { code?: string }).code === 'ENOENT')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nodeFs.isSymlink is true for a link itself only, false for a folder, a path through a link or a missing path', async () => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'orca-marimo-fs-')))
  try {
    await mkdir(`${dir}/real`)
    await symlink(`${dir}/real`, `${dir}/link`)
    assert.equal(await nodeFs.isSymlink(`${dir}/link`), true)
    assert.equal(await nodeFs.isSymlink(`${dir}/real`), false)
    assert.equal(await nodeFs.isSymlink(`${dir}/link/`), false)
    assert.equal(await nodeFs.isSymlink(`${dir}/nope`), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
