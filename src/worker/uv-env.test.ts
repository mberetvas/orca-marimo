import { assert, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { fakeDeps } from './fake-deps'
import type { RunResult } from './runner'
import {
  assertAbsolutePath,
  checkConstraints,
  checkHealth,
  cleanDist,
  cleanExtra,
  cleanPackages,
  cleanPin,
  constraintWarnings,
  extraState,
  freezeEnv,
  listExtras,
  listInstalled,
  listOutdated,
  pipCheckCommand,
  previewInstall,
  quietCwd,
  scanImports
} from './uv-env'

const ENV = '/home/u/.orca-marimo/envs/default'
const QUIET = '/home/u/.orca-marimo/empty'
const ok = (stdout: string, stderr = ''): RunResult => ({ code: 0, stdout, stderr })
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c
const uvKey = (...args: string[]) => joinCommand(['uv', 'pip', ...args])
const pyKey = (script: string, ...args: string[]) => joinCommand([`${ENV}/bin/python`, '-I', `/plugin/python/${script}`, ...args])

// --- quietCwd security invariants ---

test('quietCwd creates the plugin-owned empty folder (mode 0700) and returns it', async () => {
  const d = fakeDeps()
  assert.equal(await d.fs.exists(QUIET), false)
  assert.equal(await quietCwd(d), QUIET)
  assert.equal(await d.fs.exists(QUIET), true)
  assert.equal(d.modes.get(QUIET), 0o700)
  assert.equal(await quietCwd(d), QUIET, 'a second call is fine')
})

test('quietCwd refuses a plugin empty folder that is not empty: a planted file there would be read by uv', async () => {
  const d = fakeDeps({ files: { [`${QUIET}/x.tar`]: 'planted' } })
  await assert.rejects(
    quietCwd(d),
    (e: unknown) => code('invalid_path')(e) && (e as Error).message.includes(`${QUIET} must be empty`)
  )
})

test('read-only uv pip and python -I helpers refuse to run when quietCwd is not empty', async () => {
  const d = fakeDeps({ files: { [`${QUIET}/evil.tar.gz`]: 'planted' } })
  await assert.rejects(listInstalled(d, ENV), code('invalid_path'))
  await assert.rejects(listOutdated(d, ENV), code('invalid_path'))
  await assert.rejects(previewInstall(d, ENV, ['polars']), code('invalid_path'))
  await assert.rejects(checkHealth(d, ENV), code('invalid_path'))
  await assert.rejects(freezeEnv(d, ENV), code('invalid_path'))
  await assert.rejects(scanImports(d, ENV, '/w/a.py'), code('invalid_path'))
  await assert.rejects(checkConstraints(d, ENV, ['a==1']), code('invalid_path'))
  await assert.rejects(listExtras(d, ENV, 'marimo'), code('invalid_path'))
  assert.deepEqual(d.ran, [])
})

// --- Read-only uv pip operations ---

test('listInstalled and listOutdated enforce --no-config and quietCwd, and reject invalid JSON', async () => {
  const listK = uvKey('list', '--no-config', '-p', ENV, '--format', 'json')
  const outdatedK = uvKey('list', '--no-config', '-p', ENV, '--outdated', '--format', 'json')
  const d = fakeDeps({
    commands: {
      [listK]: ok('[{"name":"marimo","version":"0.25.0","extra":"dropped"}]'),
      [outdatedK]: ok('[{"name":"polars","version":"1.0","latest_version":"1.2"}]')
    }
  })

  assert.deepEqual(await listInstalled(d, ENV), [{ name: 'marimo', version: '0.25.0' }])
  assert.deepEqual(await listOutdated(d, ENV), [{ name: 'polars', version: '1.0', latest: '1.2' }])
  assert.equal(d.cwds.get(listK), QUIET)
  assert.equal(d.cwds.get(outdatedK), QUIET)

  const badJson = fakeDeps({
    commands: {
      [listK]: ok('not json'),
      [outdatedK]: ok('{"not":"array"}')
    }
  })
  await assert.rejects(listInstalled(badJson, ENV), code('pip_failed'))
  await assert.rejects(listOutdated(badJson, ENV), code('pip_failed'))
})

test('previewInstall parses dry-run changes from stderr for both install and upgrade modes', async () => {
  const installK = uvKey('install', '--no-config', '-p', ENV, '--dry-run', '--no-build', 'duckdb')
  const upgradeK = uvKey(
    'install',
    '--no-config',
    '-p',
    ENV,
    '--dry-run',
    '--no-build',
    '--upgrade-package',
    'marimo',
    '--upgrade-package',
    'polars',
    'marimo',
    'polars'
  )
  const d = fakeDeps({
    commands: {
      [installK]: ok('', 'Resolved 1 package in 10ms\n + duckdb==1.2.0\n'),
      [upgradeK]: ok('', ' - marimo==0.25.0\n + marimo==0.26.0\n - polars==1.0.0\n + polars==1.1.0\n')
    }
  })

  assert.deepEqual(await previewInstall(d, ENV, ['duckdb']), [{ name: 'duckdb', from: null, to: '1.2.0' }])
  assert.deepEqual(await previewInstall(d, ENV, ['marimo', 'polars'], { upgrade: true }), [
    { name: 'marimo', from: '0.25.0', to: '0.26.0' },
    { name: 'polars', from: '1.0.0', to: '1.1.0' }
  ])
  assert.equal(d.cwds.get(installK), QUIET)
  assert.equal(d.cwds.get(upgradeK), QUIET)

  const failing = fakeDeps({ commands: { [installK]: { code: 2, stdout: '', stderr: 'Using Python 3.12\nNo solution found\n' } } })
  await assert.rejects(
    previewInstall(failing, ENV, ['duckdb']),
    (e: unknown) => code('pip_failed')(e) && (e as Error).message === 'No solution found'
  )
})

test('checkHealth handles exit 0 (ok), exit 1 (incompatibilities), and exit 2 (uv failure)', async () => {
  const k = uvKey('check', '--no-config', '-p', ENV)

  const healthy = fakeDeps({ commands: { [k]: ok('', 'Checked 5 packages in 2ms\nAll installed packages are compatible\n') } })
  assert.deepEqual(await checkHealth(healthy, ENV), { ok: true, problems: [] })
  assert.equal(healthy.cwds.get(k), QUIET)

  const broken = fakeDeps({
    commands: {
      [k]: {
        code: 1,
        stdout: '',
        stderr: 'Using Python 3.12\nChecked 5 packages in 2ms\nFound 1 incompatibility\nThe package `a` requires `b>=2`, but `1` is installed\n'
      }
    }
  })
  assert.deepEqual(await checkHealth(broken, ENV), {
    ok: false,
    problems: ['The package `a` requires `b>=2`, but `1` is installed']
  })

  const crashed = fakeDeps({ commands: { [k]: { code: 2, stdout: '', stderr: 'error: invalid env\n' } } })
  await assert.rejects(checkHealth(crashed, ENV), (e: unknown) => code('pip_failed')(e) && (e as Error).message.includes('invalid env'))
})

test('freezeEnv runs uv pip freeze --no-config from quietCwd and throws pip_failed on failure', async () => {
  const k = uvKey('freeze', '--no-config', '-p', ENV)
  const d = fakeDeps({ commands: { [k]: ok('marimo==0.25.0\n') } })
  assert.equal(await freezeEnv(d, ENV), 'marimo==0.25.0\n')
  assert.equal(d.cwds.get(k), QUIET)

  const bad = fakeDeps({ commands: { [k]: { code: 2, stdout: '', stderr: 'boom\n' } } })
  await assert.rejects(freezeEnv(bad, ENV), code('pip_failed'))
})

// --- Embedded Python helpers ---

test('scanImports runs python -I scan_imports.py from quietCwd and maps missing modules, errors, and bad JSON', async () => {
  const k = pyKey('scan_imports.py', '/w/nb.py')
  const d = fakeDeps({
    overrides: { pluginDir: '/plugin/' },
    commands: {
      [k]: ok(
        JSON.stringify({
          missing: [{ module: 'cv2', locations: [{ file: '/w/nb.py', line: 3 }], optional: false }]
        })
      )
    }
  })
  const missing = await scanImports(d, ENV, '/w/nb.py')
  assert.equal(missing.length, 1)
  assert.equal(missing[0].module, 'cv2')
  assert.equal(missing[0].guess, 'opencv-python')
  assert.equal(d.cwds.get(k), QUIET)

  const noPy = fakeDeps({ commands: { [k]: { code: 127, stdout: '', stderr: 'not found' } } })
  await assert.rejects(scanImports(noPy, ENV, '/w/nb.py'), code('env_missing'))

  const failed = fakeDeps({ commands: { [k]: { code: 1, stdout: '', stderr: 'line1\nSyntaxError: bad\n' } } })
  await assert.rejects(
    scanImports(failed, ENV, '/w/nb.py'),
    (e: unknown) => code('scan_failed')(e) && (e as Error).message === 'SyntaxError: bad'
  )

  const badJson = fakeDeps({ commands: { [k]: ok('not json') } })
  await assert.rejects(scanImports(badJson, ENV, '/w/nb.py'), code('scan_failed'))
})

test('checkConstraints short-circuits empty pairs, runs python -I check_constraints.py, and returns { failed } on errors', async () => {
  const empty = fakeDeps()
  assert.deepEqual(await checkConstraints(empty, ENV, []), { conflicts: [], unverifiable: [] })
  assert.deepEqual(empty.ran, [])

  const k = pyKey('check_constraints.py', 'pymdown-extensions==13.0')
  const okDeps = fakeDeps({
    commands: {
      [k]: ok(
        JSON.stringify({
          conflicts: [{ package: 'pymdown-extensions', to: '13.0', dependent: 'marimo', requires: '<12', violated: '<12' }],
          unverifiable: []
        })
      )
    }
  })
  const verdict = await checkConstraints(okDeps, ENV, ['pymdown-extensions==13.0'])
  assert.equal('failed' in verdict, false)
  assert.equal(okDeps.cwds.get(k), QUIET)
  assert.deepEqual(constraintWarnings(verdict), ['Breaks marimo (needs pymdown-extensions<12)'])
  assert.deepEqual(constraintWarnings(verdict, (dep) => dep === 'marimo'), [])

  const badJson = fakeDeps({ commands: { [k]: ok('not json') } })
  const failedVerdict = await checkConstraints(badJson, ENV, ['pymdown-extensions==13.0'])
  assert.equal('failed' in failedVerdict, true)
  assert.ok(constraintWarnings(failedVerdict)[0].startsWith("Could not check the installed packages' requirements:"))
})

test('listExtras runs python -I extras.py from quietCwd, computes extraState, and reports errors as pip_failed', async () => {
  assert.equal(extraState(3, 3), 'full')
  assert.equal(extraState(0, 0), 'full')
  assert.equal(extraState(1, 3), 'partial')
  assert.equal(extraState(0, 3), 'empty')

  const k = pyKey('extras.py', 'marimo')
  const d = fakeDeps({
    commands: {
      [k]: ok(JSON.stringify({ dist: 'marimo', version: '0.26.0', extras: [{ name: 'sql', requires: ['duckdb'], installed: 1, total: 1 }] }))
    }
  })
  assert.deepEqual(await listExtras(d, ENV, 'marimo'), {
    dist: 'marimo',
    version: '0.26.0',
    extras: [{ name: 'sql', requires: ['duckdb'], installed: 1, total: 1, state: 'full' }]
  })
  assert.equal(d.cwds.get(k), QUIET)

  const missing = fakeDeps({ commands: { [k]: ok('{"dist":"marimo","error":"not_installed"}') } })
  assert.deepEqual(await listExtras(missing, ENV, 'marimo'), { dist: 'marimo', error: 'not_installed' })

  const badJson = fakeDeps({ commands: { [k]: ok('{bad') } })
  await assert.rejects(listExtras(badJson, ENV, 'marimo'), code('pip_failed'))
})

// --- Input validation & command helpers ---

test('validation helpers accept valid inputs and reject flags, whitespace, archives, and invalid specs', () => {
  assert.deepEqual(cleanPackages([' polars ', 'marimo']), ['polars', 'marimo'])
  assert.throws(() => cleanPackages([]), code('invalid_name'))
  assert.throws(() => cleanPackages(['-e']), code('invalid_name'))
  assert.throws(() => cleanPackages(['a b']), code('invalid_name'))

  assert.equal(cleanDist(' marimo '), 'marimo')
  assert.throws(() => cleanDist('marimo[sql]'), code('invalid_name'))
  assert.throws(() => cleanDist('x.tar.gz'), code('invalid_name'))

  assert.equal(cleanExtra(' sql '), 'sql')
  assert.throws(() => cleanExtra('-flag'), code('invalid_name'))

  assert.deepEqual(cleanPin('polars', '1.2.3'), { pkg: 'polars', version: '1.2.3', spec: 'polars==1.2.3' })
  assert.throws(() => cleanPin('polars', '-1'), code('invalid_name'))
  assert.throws(() => cleanPin('polars>=1', '1.2.3'), code('invalid_name'))

  assertAbsolutePath('/w/nb.py', 'notebook path')
  assert.throws(() => assertAbsolutePath('nb.py', 'notebook path'), code('invalid_path'))
  assert.throws(() => assertAbsolutePath('-nb.py', 'notebook path'), code('invalid_path'))

  assert.equal(pipCheckCommand(ENV), `'uv' 'pip' 'check' '--no-config' '-p' '${ENV}'`)
})
