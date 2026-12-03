import { assert, test } from 'orca/testing'
import type { EnvKind, EnvRecord } from '../protocol'
import { canModify, createEnvCommands, isPypiRequirement, normalizePackageName, resolveLaunchEnv, validEnvName } from './envs'

const rec = (id: string, kind: EnvKind, allowChanges = false): EnvRecord => ({
  id,
  name: id,
  path: `/e/${id}`,
  kind,
  allowChanges
})

test('canModify: plugin envs always, others only with allowChanges', () => {
  for (const allow of [false, true]) assert.equal(canModify(rec('p', 'plugin', allow)), true)
  for (const kind of ['uv-tool', 'existing'] as const) {
    assert.equal(canModify(rec('x', kind, false)), false)
    assert.equal(canModify(rec('x', kind, true)), true)
  }
})

test('resolveLaunchEnv: inline deps run in a sandbox with the default env', () => {
  const envs = [rec('default', 'plugin'), rec('mine', 'existing')]
  assert.deepEqual(
    resolveLaunchEnv({ hasInlineDeps: true, projectEnvId: 'mine', envs, defaultEnvId: 'default' }),
    { mode: 'sandbox', env: envs[0] }
  )
})

test('resolveLaunchEnv: a chosen project env runs without a warning', () => {
  const envs = [rec('default', 'plugin'), rec('mine', 'existing')]
  assert.deepEqual(
    resolveLaunchEnv({ hasInlineDeps: false, projectEnvId: 'mine', envs, defaultEnvId: 'default' }),
    { mode: 'env', env: envs[1], warning: null }
  )
})

test('resolveLaunchEnv: nothing chosen uses the default env with the marimo-only warning', () => {
  const envs = [rec('default', 'plugin')]
  assert.deepEqual(
    resolveLaunchEnv({ hasInlineDeps: false, projectEnvId: null, envs, defaultEnvId: 'default' }),
    { mode: 'env', env: envs[0], warning: 'marimo-only' }
  )
})

test('resolveLaunchEnv: the default env missing from the list throws env_missing', () => {
  for (const hasInlineDeps of [true, false]) {
    assert.throws(
      () => resolveLaunchEnv({ hasInlineDeps, projectEnvId: null, envs: [], defaultEnvId: 'default' }),
      (e: unknown) => (e as { code?: string }).code === 'env_missing'
    )
  }
})

test('resolveLaunchEnv: a chosen env that is not in the list throws env_missing', () => {
  assert.throws(
    () =>
      resolveLaunchEnv({
        hasInlineDeps: false,
        projectEnvId: 'gone',
        envs: [rec('default', 'plugin')],
        defaultEnvId: 'default'
      }),
    (e: unknown) => (e as { code?: string }).code === 'env_missing'
  )
})

test('createEnvCommands quotes every part and pins python when given', () => {
  assert.deepEqual(createEnvCommands('/h/.orca-marimo/envs/my env', '3.12', ['polars']), [
    "'uv' 'venv' '--no-project' '--no-config' '/h/.orca-marimo/envs/my env' '--python' '3.12'",
    "'uv' 'pip' 'install' '--no-config' '-p' '/h/.orca-marimo/envs/my env' 'marimo[recommended]' 'polars'"
  ])
  assert.deepEqual(createEnvCommands('/e/a', null, []), [
    "'uv' 'venv' '--no-project' '--no-config' '/e/a'",
    "'uv' 'pip' 'install' '--no-config' '-p' '/e/a' 'marimo[recommended]'"
  ])
})

test('createEnvCommands adds --clear right after --no-config when replacing', () => {
  assert.deepEqual(createEnvCommands('/e/a', '3.12', [], true), [
    "'uv' 'venv' '--no-project' '--no-config' '--clear' '/e/a' '--python' '3.12'",
    "'uv' 'pip' 'install' '--no-config' '-p' '/e/a' 'marimo[recommended]'"
  ])
})

test('validEnvName accepts lowercase slugs only', () => {
  for (const ok of ['default', 'a', 'my-env_2', '0x']) assert.equal(validEnvName(ok), true)
  for (const bad of ['', 'My', '-a', '_a', 'a b', 'a/b', '..', 'a.b']) assert.equal(validEnvName(bad), false)
})

test('normalizePackageName: lowercase, -/_/. alike, extras and specifiers stripped', () => {
  assert.equal(normalizePackageName('Opencv_Python'), 'opencv-python')
  assert.equal(normalizePackageName('zope.interface'), 'zope-interface')
  assert.equal(normalizePackageName('dlt[postgres]>=1.0'), 'dlt')
  assert.equal(normalizePackageName('scikit-learn==1.5.*'), 'scikit-learn')
  assert.equal(normalizePackageName('a__b--c..d'), 'a-b-c-d')
})

test('isPypiRequirement accepts a name with optional extras and version specifiers', () => {
  for (const ok of [
    'dlt',
    'Opencv_Python',
    'zope.interface',
    'polars>=1.0',
    'dlt[postgres]>=1.0',
    'marimo[recommended,sql]',
    'scikit-learn==1.5.*',
    'a>=1,<2',
    'pkg~=1.4.2',
    'x!=1.0',
    'x<2',
    'x>1',
    'x<=2.0rc1',
    'x==1!2.0+local'
  ]) {
    assert.equal(isPypiRequirement(ok), true, ok)
  }
})

test('isPypiRequirement refuses names that uv reads as local archive files, in any case', () => {
  for (const ext of ['whl', 'zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz', 'tar.lz', 'tar.lzma', 'tgz', 'tbz', 'txz', 'tlz', 'egg']) {
    for (const bad of [`x.${ext}`, `X.${ext.toUpperCase()}`, `pkg-1.0.${ext}`, `x.${ext}[extra]`, `x.${ext}>=1`, `x.${ext}==1.0,<2`]) {
      assert.equal(isPypiRequirement(bad), false, bad)
    }
  }
  assert.equal(isPypiRequirement('x.Tar.Gz'), false)
  assert.equal(isPypiRequirement('x.WhL'), false)
})

test('isPypiRequirement still accepts dotted names that are real PyPI names', () => {
  for (const ok of ['zope.interface', 'ruamel.yaml', 'ruamel.yaml>=0.17', 'backports.zoneinfo', 'x.zipper', 'a.egg-info', 'tar.gzip', 'x.tarball', 'x.tar.lzmax', 'zope.interface[test]>=5']) {
    assert.equal(isPypiRequirement(ok), true, ok)
  }
})

test('isPypiRequirement refuses URLs, paths, direct references, VCS specs and anything else', () => {
  for (const bad of [
    '',
    '-e x',
    'https://example.com/pkg.tar.gz',
    'http://example.com/pkg.whl',
    'file:///tmp/pkg',
    'git+https://github.com/o/r.git',
    'git+ssh://git@github.com/o/r.git@main',
    'pkg@https://example.com/pkg.whl',
    'pkg@git+https://github.com/o/r.git',
    'pkg @ https://example.com/pkg.whl',
    './pkg',
    '../pkg',
    '/abs/pkg',
    '~/pkg',
    '~',
    '.',
    '..',
    'a/b',
    'a\\b',
    '.[extra]',
    'pkg.tar.gz/x',
    'pkg==',
    'pkg>=1.0,',
    'pkg[x',
    'pkg==1.0 ; python_version < "3"',
    'a b',
    'a\nb',
    'pkg==1.0@x'
  ]) {
    assert.equal(isPypiRequirement(bad), false, JSON.stringify(bad))
  }
})
