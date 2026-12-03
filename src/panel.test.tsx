import { assert, afterEach, mount, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from './protocol'
import * as panelModule from './panel'
import { validTab } from './panel/nav'
import { PlanView } from './panel/plan'
import { hostWith, TABLE } from './panel/test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

test('the tab strip fits a narrow sidebar: four short labels, no icons, and no Status tab', async () => {
  panel = await mount(panelModule, { host: hostWith() })
  const tabs = panel.findAll({ type: 'Tab' })
  assert.deepEqual(tabs.map((t) => t.props.label), ['Notebooks', 'Running', 'Envs', 'Packages'])
  assert.deepEqual(tabs.map((t) => t.props.value), ['notebooks', 'running', 'environment', 'packages'])
  assert.ok(tabs.every((t) => t.props.icon === undefined), 'no Tab has an icon')
})

test('a remembered Status tab (an older panel) falls back to Notebooks', () => {
  assert.equal(validTab('status'), 'notebooks')
  assert.equal(validTab('nonsense'), 'notebooks')
  for (const tab of ['notebooks', 'running', 'environment', 'packages']) assert.equal(validTab(tab), tab)
})

const PLAN: CommandPlan = {
  id: 'p1',
  title: 'Create the default env',
  commands: ['uv venv ~/.orca-marimo/envs/default', "uv pip install marimo"],
  warnings: ['This downloads packages', 'Needs network'],
  kind: 'env-create'
}

test('PlanView shows the commands, each warning, and calls Confirm / Cancel', async () => {
  let confirmed = 0
  let cancelled = 0
  panel = await mount(() => (
    <PlanView plan={PLAN} onConfirm={() => confirmed++} onCancel={() => cancelled++} />
  ))
  const code = panel.find({ type: 'CodeView' })
  assert.ok(code)
  const tree = JSON.stringify(panel.tree())
  assert.ok(tree.includes('uv venv ~/.orca-marimo/envs/default\\nuv pip install marimo'))
  assert.ok(tree.includes('"language":"shell"'))
  const callouts = panel.findAll({ type: 'Callout' })
  assert.deepEqual(callouts.map((c) => c.text), ['This downloads packages', 'Needs network'])
  assert.ok(callouts.every((c) => c.props.tone === 'warning'))
  assert.equal(panel.find({ text: 'Confirm' })?.props.tone, 'accent')
  assert.equal(panel.find({ type: 'Card' })?.label, 'Create the default env')
  await panel.press({ text: 'Confirm' })
  assert.equal(confirmed, 1)
  await panel.press({ text: 'Cancel' })
  assert.equal(cancelled, 1)
  assert.deepEqual(panel.warnings, [])
})

test('PlanView busy disables both buttons', async () => {
  panel = await mount(() => <PlanView plan={PLAN} busy onConfirm={() => {}} onCancel={() => {}} />)
  assert.ok(JSON.stringify(panel.tree()).includes('"disabled":true'))
})

// "Open in": the choice lives in plugin storage under `openIn`, shared with the worker (which honours it).
const OPEN_IN_OPTIONS = [
  { value: 'orca', label: 'Orca tab' },
  { value: 'system', label: 'System browser' }
]

test('Notebooks tab: the Open in select defaults to the Orca tab and lists both choices', async () => {
  panel = await mount(panelModule, { host: hostWith() })
  assert.deepEqual(panel.find({ type: 'Select', label: 'Open in' })?.props.options, OPEN_IN_OPTIONS)
  assert.equal(panel.valueOf({ label: 'Open in' }), 'orca')
  assert.deepEqual(panel.refusals, [])
  assert.deepEqual(panel.warnings, [])
})

test('choosing System browser is stored under openIn in the plugin storage', async () => {
  panel = await mount(panelModule, { host: hostWith() })
  await panel.select({ label: 'Open in' }, 'system')
  assert.equal(panel.valueOf({ label: 'Open in' }), 'system')
  assert.equal(panel.persisted.storage.openIn, 'system')
  assert.deepEqual(panel.refusals, [])
})

test('the stored Open in choice is shown when the panel loads', async () => {
  panel = await mount(panelModule, { host: hostWith({}, { openIn: 'system' }) })
  assert.equal(panel.valueOf({ label: 'Open in' }), 'system')
})

test('Running tab has the same Open in select, and it follows the Notebooks tab', async () => {
  panel = await mount(panelModule, { host: hostWith({ 'runtimes.list': () => ({ rows: [] }) }) })
  await panel.select({ type: 'Tabs' }, 'running')
  assert.deepEqual(panel!.find({ type: 'Select', label: 'Open in' })?.props.options, OPEN_IN_OPTIONS)
  assert.equal(panel!.valueOf({ label: 'Open in' }), 'orca')
  await panel!.select({ label: 'Open in' }, 'system')
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  assert.equal(panel!.valueOf({ label: 'Open in' }), 'system')
})

test('Open sends no openIn with its request: the worker reads the stored choice', async () => {
  const seen: unknown[] = []
  panel = await mount(panelModule, {
    host: hostWith({
      'notebook.open': (input: unknown) => {
        seen.push(input)
        return { url: 'http://localhost:2718', port: 2718, warning: null }
      }
    })
  })
  await panel.select({ label: 'Open in' }, 'system')
  await panel.selectRows({ label: TABLE }, ['/Users/me/proj/a.py'])
  await panel.press({ text: 'Open' })
  assert.deepEqual(seen, [{ path: '/Users/me/proj/a.py', workspaceId: 'w1' }])
})
