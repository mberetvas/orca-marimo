import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { joinCommand } from '../core/shell'
import { activateWith } from '../worker'
import { fakeDeps } from '../worker/fake-deps'

test('status.get checks the default env when no envId is given', async () => {
  const marimo = joinCommand(['/home/u/.orca-marimo/envs/default/bin/marimo', '--version'])
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWith(
          orca,
          fakeDeps({ orca, commands: { [marimo]: { code: 0, stdout: '0.25.2\n', stderr: '' } } })
        )
    } as any,
    { host: mockHost({}) }
  )
  const { rows } = (await worker.request('status.get', {})) as { rows: { id: string; state: string; detail: string }[] }
  assert.equal(rows.length, 6)
  const cli = rows.find((r) => r.id === 'marimo-cli')!
  assert.equal(cli.state, 'ok')
  assert.equal(cli.detail, '0.25.2')
  assert.equal(rows.find((r) => r.id === 'uv')!.state, 'missing')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

const mountStatus = (storage: Record<string, unknown>, commands = {}) =>
  mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWith(orca, fakeDeps({ orca, commands })) } as any,
    { host: mockHost({ storage: storage as never }) }
  )

test('status.get checks the env named by envId', async () => {
  const marimo = joinCommand(['/p/.venv/bin/marimo', '--version'])
  const worker = await mountStatus(
    { envs: [{ id: 'existing:ab', name: 'proj', path: '/p/.venv', kind: 'existing', allowChanges: false }] },
    { [marimo]: { code: 0, stdout: '0.30.0\n', stderr: '' } }
  )
  const { rows } = (await worker.request('status.get', { envId: 'existing:ab' })) as {
    rows: { id: string; detail: string }[]
  }
  assert.equal(rows.find((r) => r.id === 'marimo-cli')!.detail, '0.30.0')
  await worker.deactivate()
})

test('status.get rejects env_missing for an unknown envId', async () => {
  const worker = await mountStatus({})
  await assert.rejects(
    worker.request('status.get', { envId: 'nope' }),
    (e: unknown) => (e as { code?: string }).code === 'env_missing' || String(e).includes('env_missing')
  )
  await worker.deactivate()
})

const FOCUSED = { workspaceId: 'w1', branch: 'main', displayName: 'w', terminals: [] }
const listOf = (hostId: string | null) => ({
  workspaces: [{ id: 'w1', kind: 'worktree', name: 'w', path: '/work/proj', branch: 'main', hostId, projectId: 'p1' }],
  truncated: false
})
const skillDetail = async (results: Record<string, unknown>) => {
  const worker = await mountWorker(
    {
      default: (orca: OrcaWorkerApi) =>
        activateWith(orca, fakeDeps({ orca, files: { '/work/proj/.claude/skills/marimo-pair/SKILL.md': '' } }))
    } as any,
    { host: mockHost({ results: results as never }) }
  )
  const { rows } = (await worker.request('status.get', {})) as { rows: { id: string; detail: string }[] }
  await worker.deactivate()
  return rows.find((r) => r.id === 'skill-marimo-pair')!.detail
}

test('status.get also looks for skills in the focused workspace', async () => {
  assert.equal(
    await skillDetail({ 'workspace.readContext': FOCUSED, 'workspace.list': listOf('local') }),
    'Installed (project)'
  )
})

test('status.get ignores the project skills when nothing is focused or the workspace is remote', async () => {
  assert.equal(await skillDetail({ 'workspace.readContext': null, 'workspace.list': listOf('local') }), 'Not installed')
  assert.equal(
    await skillDetail({ 'workspace.readContext': FOCUSED, 'workspace.list': listOf('ssh:x') }),
    'Not installed'
  )
})
