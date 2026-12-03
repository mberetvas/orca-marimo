import { assert, test } from 'orca/testing'
import type { EnvRecord } from '../protocol'
import { fakeDeps } from '../worker/fake-deps'
import { joinCommand } from './shell'
import { checkAvailability } from './availability'

const env: EnvRecord = {
  id: 'default',
  name: 'default',
  path: '/home/u/.orca-marimo/envs/default',
  kind: 'plugin',
  allowChanges: false
}
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' })
const UV = joinCommand(['uv', '--version'])
const MARIMO = joinCommand([`${env.path}/bin/marimo`, '--version'])
const PYTHON = joinCommand([`${env.path}/bin/python`, '-c', 'import marimo'])
const ORCA = joinCommand(['/orca/bin/orca', '--version'])
const SKILLS = {
  '/home/u/.claude/skills/marimo-notebook/SKILL.md': '',
  '/home/u/.claude/skills/marimo-pair/SKILL.md': ''
}
const ALL_OK = {
  [UV]: ok('uv 0.11.23 (3cdf50e09 2026-01-01)\n'),
  [MARIMO]: ok('0.25.2\n'),
  [PYTHON]: ok(''),
  [ORCA]: ok('1.4.0\n')
}

test('availability: everything found gives six ok rows in order', async () => {
  const deps = fakeDeps({ files: SKILLS, commands: ALL_OK })
  const rows = await checkAvailability(deps, env)
  assert.deepEqual(
    rows.map((r) => [r.id, r.state]),
    [
      ['uv', 'ok'],
      ['marimo-cli', 'ok'],
      ['marimo-lib', 'ok'],
      ['skill-marimo-notebook', 'ok'],
      ['skill-marimo-pair', 'ok'],
      ['orca-cli', 'ok']
    ]
  )
  assert.equal(rows.find((r) => r.id === 'marimo-cli')!.detail, '0.25.2')
  assert.equal(rows.find((r) => r.id === 'uv')!.detail, '0.11.23')
  assert.equal(rows.find((r) => r.id === 'orca-cli')!.detail, '1.4.0')
})

test('availability: missing uv shows the install command', async () => {
  const deps = fakeDeps({ files: SKILLS, commands: { ...ALL_OK, [UV]: { code: 127, stdout: '', stderr: '' } } })
  const uv = (await checkAvailability(deps, env)).find((r) => r.id === 'uv')!
  assert.equal(uv.state, 'missing')
  assert.ok(uv.fix!.includes('astral.sh/uv/install.sh'))
  assert.ok(uv.fix!.includes('curl -LsSf https://astral.sh/uv/install.sh | sh'))
})

test('availability: a deleted env is missing, points at the Envs tab and never runs which', async () => {
  const deps = fakeDeps({ files: SKILLS, commands: { [UV]: ALL_OK[UV], [ORCA]: ALL_OK[ORCA] } })
  const rows = await checkAvailability(deps, env)
  for (const id of ['marimo-cli', 'marimo-lib']) {
    const row = rows.find((r) => r.id === id)!
    assert.equal(row.state, 'missing')
    assert.ok(row.fix!.includes('Envs tab'))
  }
  assert.equal(rows.find((r) => r.id === 'marimo-cli')!.fix, 'Create the default env in the Envs tab')
  assert.ok(deps.ran.every((c) => !c.includes('which')))
})

test('availability: python without marimo is missing with an install hint', async () => {
  const deps = fakeDeps({
    files: SKILLS,
    commands: { ...ALL_OK, [PYTHON]: { code: 1, stdout: '', stderr: 'ModuleNotFoundError' } }
  })
  const row = (await checkAvailability(deps, env)).find((r) => r.id === 'marimo-lib')!
  assert.equal(row.state, 'missing')
  assert.ok(row.fix!.includes('Envs tab'))
})

test('availability: no env record leaves both marimo rows missing and runs nothing in an env', async () => {
  const deps = fakeDeps({ files: SKILLS, commands: ALL_OK })
  const rows = await checkAvailability(deps, null)
  assert.equal(rows.find((r) => r.id === 'marimo-cli')!.state, 'missing')
  assert.equal(rows.find((r) => r.id === 'marimo-lib')!.state, 'missing')
  assert.deepEqual(deps.ran.sort(), [ORCA, UV].sort())
})

test('availability: missing skill names the skill', async () => {
  const deps = fakeDeps({
    files: { '/home/u/.claude/skills/marimo-pair/SKILL.md': '' },
    commands: ALL_OK
  })
  const row = (await checkAvailability(deps, env)).find((r) => r.id === 'skill-marimo-notebook')!
  assert.equal(row.state, 'missing')
  assert.ok(row.fix!.includes('marimo-notebook'))
})

test('availability: an unknown orca CLI is a warning, not an error', async () => {
  const deps = fakeDeps({ files: SKILLS, commands: ALL_OK, overrides: { orcaBin: async () => null } })
  const row = (await checkAvailability(deps, env)).find((r) => r.id === 'orca-cli')!
  assert.equal(row.state, 'warn')
  assert.equal(row.fix, 'Orca CLI not found; tabs open through a terminal instead')
  assert.ok(deps.ran.every((c) => !c.includes('/orca/bin/orca')))
})

test('availability: a rejecting orcaBin becomes the orca warn row, not a failure', async () => {
  const deps = fakeDeps({
    files: SKILLS,
    commands: ALL_OK,
    overrides: { orcaBin: () => Promise.reject(new Error('lookup blew up')) }
  })
  const rows = await checkAvailability(deps, env)
  assert.equal(rows.length, 6)
  assert.equal(rows.find((r) => r.id === 'orca-cli')!.state, 'warn')
  assert.equal(rows.find((r) => r.id === 'uv')!.state, 'ok')
})

const skillRow = async (files: Record<string, string>, id = 'skill-marimo-notebook', workspace?: string | null) => {
  const deps = fakeDeps({ files, commands: ALL_OK })
  return (await checkAvailability(deps, env, workspace)).find((r) => r.id === id)!
}

test('skills: ~/.claude/skills/<name> says plain Installed', async () => {
  const row = await skillRow({ '/home/u/.claude/skills/marimo-notebook/SKILL.md': '' })
  assert.equal(row.state, 'ok')
  assert.equal(row.detail, 'Installed')
})

test('skills: a skill synced from claude.ai is found under skills/synced/<uuid>', async () => {
  const row = await skillRow({ '/home/u/.claude/skills/synced/e5d1-c356/marimo-notebook/SKILL.md': '' })
  assert.equal(row.state, 'ok')
  assert.equal(row.detail, 'Installed (claude.ai sync)')
})

test('skills: a plugin skill is found under plugins/cache/<marketplace>/<plugin>/<version>/skills', async () => {
  const row = await skillRow(
    { '/home/u/.claude/plugins/cache/market/marimo-tools/1.2.0/skills/marimo-pair/SKILL.md': '' },
    'skill-marimo-pair'
  )
  assert.equal(row.state, 'ok')
  assert.equal(row.detail, 'Installed (plugin marimo-tools)')
})

test('skills: the focused workspace .claude/skills counts, and only when a workspace is known', async () => {
  const files = { '/work/proj/.claude/skills/marimo-notebook/SKILL.md': '' }
  const found = await skillRow(files, 'skill-marimo-notebook', '/work/proj')
  assert.equal(found.state, 'ok')
  assert.equal(found.detail, 'Installed (project)')
  assert.equal((await skillRow(files, 'skill-marimo-notebook', null)).state, 'missing')
  assert.equal((await skillRow(files)).state, 'missing')
})

test('skills: the first location wins', async () => {
  const row = await skillRow(
    {
      '/home/u/.claude/skills/synced/a/marimo-notebook/SKILL.md': '',
      '/home/u/.claude/plugins/cache/m/p/1/skills/marimo-notebook/SKILL.md': '',
      '/work/proj/.claude/skills/marimo-notebook/SKILL.md': ''
    },
    'skill-marimo-notebook',
    '/work/proj'
  )
  assert.equal(row.detail, 'Installed (claude.ai sync)')
  const both = await skillRow(
    {
      '/home/u/.claude/skills/marimo-notebook/SKILL.md': '',
      '/home/u/.claude/skills/synced/a/marimo-notebook/SKILL.md': ''
    },
    'skill-marimo-notebook'
  )
  assert.equal(both.detail, 'Installed')
})

test('skills: a missing skill still points at ~/.claude/skills', async () => {
  const row = await skillRow({
    '/home/u/.claude/skills/synced/a/other-skill/SKILL.md': '',
    '/home/u/.claude/plugins/cache/m/p/1/skills/other/SKILL.md': ''
  })
  assert.equal(row.state, 'missing')
  assert.equal(row.detail, 'Not installed')
  assert.equal(row.fix, 'Install the marimo-notebook skill into ~/.claude/skills')
})

test('skills: an absent synced or cache folder is a miss, not a failure', async () => {
  const row = await skillRow({})
  assert.equal(row.state, 'missing')
})

test('skills: the search lists folders and never walks them recursively', async () => {
  const listed: string[] = []
  const deps = fakeDeps({ commands: ALL_OK })
  const real = deps.fs.listDir
  deps.fs.listDir = async (p) => {
    listed.push(p)
    return real(p)
  }
  await checkAvailability(deps, env, '/work/proj')
  assert.ok(listed.length <= 6, `listed ${listed.length} folders`)
  assert.ok(listed.every((p) => p.startsWith('/home/u/.claude/')))
})

test('skills: a huge synced folder is read only up to a bound', async () => {
  const files: Record<string, string> = {}
  for (let i = 0; i < 3000; i++) files[`/home/u/.claude/skills/synced/u${i}/x/SKILL.md`] = ''
  files['/home/u/.claude/skills/synced/u2999/marimo-notebook/SKILL.md'] = ''
  const deps = fakeDeps({ files, commands: ALL_OK })
  let probes = 0
  const real = deps.fs.exists
  deps.fs.exists = async (p) => {
    probes++
    return real(p)
  }
  await checkAvailability(deps, env)
  assert.ok(probes < 2500, `${probes} probes`)
})
