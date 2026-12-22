import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { nodeFs } from '../worker/fs'
import { changeLine, parseCheck, parseDryRun, parseOutdated, parsePipList } from './packages'

const fixture = (name: string) =>
  nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))

test('parsePipList reads the real `uv pip list --format json`', async () => {
  const packages = parsePipList(await fixture('pip-list.json'))
  assert.ok(packages.length > 50)
  assert.deepEqual(packages.find((p) => p.name === 'marimo'), { name: 'marimo', version: '0.26.0' })
  assert.ok(packages.some((p) => p.name === 'pandas'))
  assert.ok(packages.every((p) => typeof p.name === 'string' && typeof p.version === 'string'))
})

test('parsePipList keeps only name and version, in the order given', () => {
  const json = '[{"name":"b","version":"2","editable_project_location":"/x"},{"name":"a","version":"1"}]'
  assert.deepEqual(parsePipList(json), [
    { name: 'b', version: '2' },
    { name: 'a', version: '1' }
  ])
  assert.deepEqual(parsePipList('[]'), [])
})

test('parsePipList throws on JSON that is not a list of packages', () => {
  for (const bad of ['', 'not json', '{}', '[1]', '[{"name":"a"}]', '[{"version":"1"}]']) {
    assert.throws(() => parsePipList(bad), /pip list/)
  }
})

test('parseDryRun merges a - and + line of one name into one change', () => {
  assert.deepEqual(parseDryRun('- marimo==0.25.2\n+ marimo==0.26.0\n+ narwhals==2.0.0'), [
    { name: 'marimo', from: '0.25.2', to: '0.26.0' },
    { name: 'narwhals', from: null, to: '2.0.0' }
  ])
})

test('parseDryRun reads a removal, and a pair that is not adjacent', () => {
  assert.deepEqual(parseDryRun('- old==1.0\n+ a==1\n+ old==2.0\n'), [
    { name: 'old', from: '1.0', to: '2.0' },
    { name: 'a', from: null, to: '1' }
  ])
  assert.deepEqual(parseDryRun(' - gone==3.1'), [{ name: 'gone', from: '3.1', to: null }])
})

test('parseDryRun reads the real output with a new package', async () => {
  assert.deepEqual(parseDryRun(await fixture('dry-run-changes.txt')), [{ name: 'tabulate', from: null, to: '0.10.0' }])
})

test('parseDryRun reads the real lines of packages installed from a wheel or a path', async () => {
  assert.deepEqual(parseDryRun(await fixture('dry-run-sources.txt')), [
    { name: 'demo', from: '1.0', to: '2.0' },
    { name: 'edit-pkg', from: '0.1', to: '0.2' },
    { name: 'src-pkg', from: '0.1', to: '0.2' }
  ])
})

test('parseDryRun ignores a source suffix on - and + lines, whatever the path holds', () => {
  const text = ' - gone==3.1 (from file:///tmp/a (b) c/gone)\n + new==1.0 (from file:///tmp/my dir (x)/new-1.0-py3-none-any.whl)\n'
  assert.deepEqual(parseDryRun(text), [
    { name: 'gone', from: '3.1', to: null },
    { name: 'new', from: null, to: '1.0' }
  ])
})

test('parseDryRun reads nothing from an output that would make no changes', async () => {
  assert.deepEqual(parseDryRun(await fixture('dry-run.txt')), [])
  assert.deepEqual(parseDryRun(''), [])
})

test('parseCheck: exit 0 is ok with no problems, whatever it printed', async () => {
  assert.deepEqual(parseCheck(0, await fixture('pip-check.txt')), { ok: true, problems: [] })
})

test('parseCheck: a failure lists one problem per incompatibility, without the uv status lines', async () => {
  const out = parseCheck(1, await fixture('pip-check-fail.txt'))
  assert.equal(out.ok, false)
  assert.deepEqual(out.problems, [
    'The package `requests` requires `charset-normalizer>=2,<4`, but it\'s not installed',
    'The package `requests` requires `idna>=2.5,<4`, but it\'s not installed',
    'The package `requests` requires `urllib3>=1.26,<3`, but it\'s not installed',
    'The package `requests` requires `certifi>=2023.5.7`, but it\'s not installed'
  ])
})

test('parseCheck: a failure with no recognisable lines still reports a problem', () => {
  assert.deepEqual(parseCheck(1, ''), { ok: false, problems: ['pip check failed (exit 1)'] })
  assert.deepEqual(parseCheck(2, 'Using Python 3.12\nChecked 3 packages in 1ms\n'), {
    ok: false,
    problems: ['pip check failed (exit 2)']
  })
})

test('parseOutdated reads the real `uv pip list --outdated --format json`', async () => {
  assert.deepEqual(parseOutdated(await fixture('outdated.json')), [
    { name: 'pymdown-extensions', version: '11.0.2', latest: '13.1.2' }
  ])
})

test('parseOutdated keeps name, version and latest, in the order given, and reads an empty list', () => {
  const json =
    '[{"name":"b","version":"1","latest_version":"2","latest_filetype":"sdist"},{"name":"a","version":"3","latest_version":"4"}]'
  assert.deepEqual(parseOutdated(json), [
    { name: 'b', version: '1', latest: '2' },
    { name: 'a', version: '3', latest: '4' }
  ])
  assert.deepEqual(parseOutdated('[]'), [])
})

test('parseOutdated throws on JSON that is not a list of outdated packages', () => {
  for (const bad of ['', 'not json', '{}', '[1]', '[{"name":"a","version":"1"}]', '[{"name":"a","latest_version":"2"}]']) {
    assert.throws(() => parseOutdated(bad), /outdated/)
  }
})

test('changeLine reads + for a new package, - for a removed one and ~ for a version change', () => {
  assert.equal(changeLine({ name: 'a', from: null, to: '1.2' }), '+ a 1.2')
  assert.equal(changeLine({ name: 'a', from: '1.0', to: null }), '- a 1.0')
  assert.equal(changeLine({ name: 'a', from: '1.0', to: '1.2' }), '~ a 1.0 -> 1.2')
})
