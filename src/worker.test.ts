// Runs src/worker.ts's activate(orca) with the orca object Orca passes, over a mock host.
import type { OrcaWorkerApi } from 'orca/worker'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { NEW_NOTEBOOK } from './handlers/library'
import { activateWith } from './worker'
import { fakeDeps } from './worker/fake-deps'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

test('activateWith mounts over a mock host with fake deps and no refusals', async () => {
  const host = mockHost({})
  let deps: ReturnType<typeof fakeDeps> | undefined
  const worker = await mountWorker(
    { default: (orca: OrcaWorkerApi) => activateWith(orca, (deps = fakeDeps({ orca }))) } as any,
    { host }
  )
  assert.equal(deps?.home, '/home/u')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('the manifest asks for exactly six capabilities, no workspace:write', async () => {
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL('../orca-plugin.json', import.meta.url)), 'utf8'))
  assert.deepEqual(
    manifest.capabilities.map((c: { kind: string }) => c.kind),
    ['workspace:read', 'terminal:send', 'terminal:read', 'storage:own', 'settings:own', 'agent:launch']
  )
})

test("the + menu's template is the same empty notebook the library makes", async () => {
  const template = await readFile(fileURLToPath(new URL('../templates/notebook.py', import.meta.url)), 'utf8')
  assert.equal(template, NEW_NOTEBOOK)
})
