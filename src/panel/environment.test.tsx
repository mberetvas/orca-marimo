import { assert, afterEach, hostError, mount, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from '../protocol'
import * as panelModule from '../panel'
import { envHost, ENVS, hostWith, TABLE, UV_OK } from './test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

const openEnvs = async (over: Record<string, unknown> = {}) => {
  panel = await mount(panelModule, { host: envHost(over) })
  await panel.select({ type: 'Tabs' }, 'environment')
  return panel
}

test('the status checklist is a section of the Envs tab: badges by state, and the fix hints', async () => {
  panel = await mount(panelModule, { host: hostWith() })
  await panel.select({ type: 'Tabs' }, 'environment')
  assert.equal(panel.find({ type: 'Badge', text: 'missing' })?.props.tone, 'danger')
  assert.equal(panel.find({ type: 'Badge', text: 'ok' })?.props.tone, 'success')
  assert.equal(panel.find({ type: 'Badge', text: 'warn' })?.props.tone, 'warning')
  assert.ok(panel.find({ type: 'Code', text: /astral\.sh\/uv/ }))
  assert.deepEqual(panel.refusals, [])
})

test('Environment tab shows the uv row of the checklist and one row per env with kind, version and lock', async () => {
  await openEnvs()
  await panel!.toggle({ type: 'Collapsible', label: 'Checks for env "open"' })
  assert.ok(panel!.find({ type: 'Badge', text: 'ok' }))
  assert.ok(panel!.find({ type: 'Text', text: '0.11.23' }))
  const version = (id: string) => panel!.find({ testId: `version-${id}` })?.text
  assert.equal(version('default'), 'marimo 0.25.2')
  assert.equal(version('existing:ab'), 'marimo missing')
  assert.equal(version('existing:cd'), 'marimo 0.24.0')
  assert.ok(panel!.find({ testId: 'locked-existing:ab' }))
  assert.equal(panel!.find({ testId: 'locked-existing:cd' }), null)
  assert.equal(panel!.find({ testId: 'locked-default' }), null)
  assert.equal(panel!.find({ type: 'Badge', text: 'locked' })?.props.tone, 'warning')
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Allow changes appears on non-plugin envs only and calls envs.setAllowChanges', async () => {
  const calls: unknown[] = []
  await openEnvs({
    'envs.setAllowChanges': (input: unknown) => {
      calls.push(input)
      return { env: { ...ENVS[1]!, allowChanges: true } }
    }
  })
  assert.equal(panel!.find({ testId: 'allow-default' }), null)
  assert.equal(panel!.find({ testId: 'allow-existing:ab' })?.props.checked, false)
  assert.equal(panel!.find({ testId: 'allow-existing:cd' })?.props.checked, true)
  await panel!.toggle({ testId: 'allow-existing:ab' })
  assert.deepEqual(calls, [{ id: 'existing:ab', allow: true }])
})

test('Env for this project shows the choice and saves a new one for the focused project', async () => {
  const calls: unknown[] = []
  await openEnvs({
    'envs.chooseForProject': (input: { envId: string | null }) => {
      calls.push(input)
      return { projectEnv: input.envId }
    }
  })
  const select = panel!.find({ type: 'Select', label: 'Env for this project' })
  assert.equal(select?.props.value, 'existing:cd')
  await panel!.select({ label: 'Env for this project' }, 'default')
  await panel!.select({ label: 'Env for this project' }, '-none')
  assert.deepEqual(calls, [
    { projectId: 'p1', envId: 'default' },
    { projectId: 'p1', envId: null }
  ])
})

test('Env for this project is disabled without a focused project', async () => {
  await openEnvs({ 'workspace.current': () => ({ workspaceId: null, projectId: null }) })
  assert.equal(panel!.find({ type: 'Select', label: 'Env for this project' })?.disabled, true)
})

test('Create env plans, shows the plan, and Confirm runs it then reports the terminal', async () => {
  const seen: { planned?: unknown; run?: unknown; cancelled?: unknown } = {}
  const plan: CommandPlan = {
    id: 'p9',
    title: 'Create env data',
    commands: ["'uv' 'venv' '--no-project' '--no-config' '/h/envs/data'"],
    warnings: ['Downloads marimo'],
    kind: 'env-create'
  }
  await openEnvs({
    'envs.planCreate': (input: unknown) => {
      seen.planned = input
      return plan
    },
    'plan.run': (input: unknown) => {
      seen.run = input
      return { terminalId: 't1' }
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'data', { replace: true })
  await panel!.type({ label: 'Python version' }, '3.12')
  await panel!.type({ label: 'Extra packages' }, 'polars, pandas')
  await panel!.press({ text: 'Plan create' })
  assert.deepEqual(seen.planned, { name: 'data', python: '3.12', packages: ['polars', 'pandas'] })
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Create env data')
  assert.ok(JSON.stringify(panel!.tree()).includes("'uv' 'venv' '--no-project' '--no-config' '/h/envs/data'"))
  assert.equal(seen.run, undefined, 'nothing runs before Confirm')
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(seen.run, { id: 'p9' })
  assert.equal(panel!.find({ type: 'Card' }), null, 'the plan is gone')
  assert.ok(panel!.summary().some((l) => l.includes('Running in terminal')))
  assert.deepEqual(panel!.refusals, [])
})

test('the plan outcome clears when another tab is opened', async () => {
  await openEnvs({
    'envs.planCreate': () => ({ id: 'p9', title: 'Create env data', commands: ['x'], warnings: [], kind: 'env-create' }),
    'plan.run': () => ({ terminalId: 't1' })
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'data', { replace: true })
  await panel!.press({ text: 'Plan create' })
  await panel!.press({ text: 'Confirm' })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'success'))
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  assert.ok(!panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'success'), 'the success line is gone')
})

test('the checklist is for the project env, and follows a new choice; Recheck asks again', async () => {
  const asked: unknown[] = []
  await openEnvs({
    'status.get': (input: unknown) => {
      asked.push(input)
      return { rows: UV_OK }
    },
    'envs.chooseForProject': (input: { envId: string | null }) => ({ projectEnv: input.envId })
  })
  assert.deepEqual(asked, [{}, { envId: 'existing:cd' }], 'the default at load, then the project env once the list is known')
  assert.ok(panel!.find({ type: 'Collapsible', label: 'Checks for env "open"' }))
  await panel!.toggle({ type: 'Collapsible', label: 'Checks for env "open"' })
  await panel!.press({ type: 'IconButton', label: 'Recheck' })
  assert.deepEqual(asked.at(-1), { envId: 'existing:cd' })
  assert.equal(asked.length, 3)
})

test('a workspace.changed event checks the same env again (the skills are per project)', async () => {
  const asked: unknown[] = []
  await openEnvs({
    'status.get': (input: unknown) => {
      asked.push(input)
      return { rows: UV_OK }
    }
  })
  const before = asked.length
  await panel!.emit('workspace.changed', { context: { workspaceId: 'w2', branch: 'main', displayName: 'x', terminals: [] } })
  assert.equal(asked.length, before + 1)
  assert.deepEqual(asked.at(-1), { envId: 'existing:cd' })
})

test('with no project env the checklist is for the default env', async () => {
  const asked: unknown[] = []
  await openEnvs({
    'envs.list': () => ({ envs: ENVS, projectEnv: null }),
    'status.get': (input: unknown) => {
      asked.push(input)
      return { rows: UV_OK }
    }
  })
  assert.deepEqual(asked, [{}])
  assert.ok(panel!.find({ type: 'Collapsible', label: 'Checks for env "default"' }))
})

test('opening the Envs tab, and its Refresh button, list the envs again', async () => {
  let lists = 0
  panel = await mount(panelModule, {
    host: envHost({
      'envs.list': () => {
        lists++
        return { envs: ENVS, projectEnv: 'existing:cd' }
      }
    })
  })
  const start = lists
  await panel.select({ type: 'Tabs' }, 'environment')
  assert.equal(lists, start + 1)
  await panel.press({ type: 'IconButton', label: 'Refresh envs' })
  assert.equal(lists, start + 2)
})

test('loading the panel scans nothing: the kept notebook is scanned when the Packages tab opens', async () => {
  let scans = 0
  panel = await mount(panelModule, {
    host: envHost({
      'packages.missing': () => {
        scans++
        return { envId: 'default', mode: 'env', missing: [] }
      }
    }),
    persisted: { plugin: { 'notebooks.selected': '/Users/me/proj/a.py' } }
  })
  assert.equal(scans, 0)
  await panel.select({ type: 'Tabs' }, 'packages')
  assert.equal(scans, 1)
})

const CREATE_PLAN: CommandPlan = {
  id: 'p9',
  title: 'Create env data',
  commands: ["'uv' 'venv' '--no-project' '--no-config' '/h/envs/data'"],
  warnings: [],
  kind: 'env-create'
}
const createFormValues = () => [
  panel!.find({ type: 'Input', label: 'Env name' })?.props.value,
  panel!.find({ type: 'Input', label: 'Python version' })?.props.value,
  panel!.find({ type: 'Input', label: 'Extra packages' })?.props.value
]
const fillCreateForm = async () => {
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'data', { replace: true })
  await panel!.type({ label: 'Python version' }, '3.12')
  await panel!.type({ label: 'Extra packages' }, 'polars, pandas')
  await panel!.press({ text: 'Plan create' })
}

test('the create form is reset once a create plan is confirmed', async () => {
  await openEnvs({ 'envs.planCreate': () => CREATE_PLAN, 'plan.run': () => ({ terminalId: 't1' }) })
  await fillCreateForm()
  assert.deepEqual(createFormValues(), ['data', '3.12', 'polars, pandas'], 'kept while the plan is shown')
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(createFormValues(), ['default', '', ''])
})

test('the create form keeps its values when Cancel or a failed run leaves the plan unrun', async () => {
  await openEnvs({
    'envs.planCreate': () => CREATE_PLAN,
    'plan.cancel': () => ({ ok: true }),
    'plan.run': () => {
      throw hostError('action_failed', 'Focus a workspace first')
    }
  })
  await fillCreateForm()
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(createFormValues(), ['data', '3.12', 'polars, pandas'])
  await panel!.press({ text: 'Cancel' })
  assert.deepEqual(createFormValues(), ['data', '3.12', 'polars, pandas'])
})

test('Cancel forgets the plan through plan.cancel', async () => {
  const cancelled: unknown[] = []
  await openEnvs({
    'envs.planCreate': () => ({ id: 'p9', title: 'Create env x', commands: ['uv venv x'], warnings: [], kind: 'env-create' }),
    'plan.cancel': (input: unknown) => {
      cancelled.push(input)
      return { ok: true }
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'x', { replace: true })
  await panel!.press({ text: 'Plan create' })
  await panel!.press({ text: 'Cancel' })
  assert.deepEqual(cancelled, [{ id: 'p9' }])
  assert.equal(panel!.find({ type: 'Card' }), null)
})

test('a plan.run failure shows its message in a danger callout and keeps the plan', async () => {
  await openEnvs({
    'envs.planCreate': () => ({ id: 'p9', title: 'Create env x', commands: ['uv venv x'], warnings: [], kind: 'env-create' }),
    'plan.run': () => {
      throw hostError('action_failed', 'Focus a workspace first')
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'x', { replace: true })
  await panel!.press({ text: 'Plan create' })
  await panel!.press({ text: 'Confirm' })
  assert.ok(panel!.find({ type: 'Card' }))
  assert.ok(
    panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('Focus a workspace first'))
  )
})

test('a planCreate failure shows its message and no plan', async () => {
  await openEnvs({
    'envs.planCreate': () => {
      throw hostError('action_failed', 'Use lowercase letters')
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await panel!.type({ label: 'Env name' }, 'Bad', { replace: true })
  await panel!.press({ text: 'Plan create' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(panel!.summary().some((l) => l.includes('Use lowercase letters')))
})

test('Add existing sends the path to envs.addExisting and reloads the list', async () => {
  const added: unknown[] = []
  let lists = 0
  await openEnvs({
    'envs.list': () => {
      lists++
      return { envs: ENVS, projectEnv: null }
    },
    'envs.addExisting': (input: unknown) => {
      added.push(input)
      return { env: ENVS[1]! }
    }
  })
  const before = lists
  await panel!.toggle({ type: 'Collapsible', label: 'Use an existing env' })
  await panel!.type({ label: 'Existing env folder' }, '~/work/.venv')
  await panel!.press({ text: 'Add existing env' })
  assert.deepEqual(added, [{ path: '~/work/.venv' }])
  assert.ok(lists > before)
})

const REMOVE_WARNING = 'Deletes /h/envs/default and everything installed in it. This cannot be undone.'
const REMOVE_PLAN: CommandPlan = {
  id: 'r1',
  title: 'Remove env default',
  commands: ["rm -rf -- '/h/envs/default'"],
  warnings: [REMOVE_WARNING],
  envId: 'default',
  kind: 'remove-env'
}

test('Envs: Remove on plugin envs that exist, Forget on the others; none on the virtual default', async () => {
  await openEnvs()
  assert.ok(panel!.find({ testId: 'remove-default' }))
  assert.equal(panel!.find({ testId: 'forget-default' }), null)
  assert.ok(panel!.find({ testId: 'forget-existing:ab' }))
  assert.equal(panel!.find({ testId: 'remove-existing:ab' }), null)
  await panel!.unmount()
  await openEnvs({ 'envs.list': () => ({ envs: [{ ...ENVS[0]!, stored: false }], projectEnv: null }) })
  assert.equal(panel!.find({ testId: 'remove-default' }), null)
})

const STRANDED_REASON = 'Its folder is missing or outside the env folder.'
const strandedList = () => ({
  envs: [
    { ...ENVS[0]!, removable: false, stored: true },
    { ...ENVS[1]!, removable: false, stored: true },
    { id: 'live', name: 'live', path: '/h/envs/live', kind: 'plugin' as const, allowChanges: false, marimoVersion: '0.25.2', removable: true, stored: true }
  ],
  projectEnv: null
})

test('Envs: a plugin env that is not removable shows Forget (with the reason) instead of Remove; a removable one keeps Remove', async () => {
  await openEnvs({ 'envs.list': strandedList })
  assert.equal(panel!.find({ testId: 'remove-default' }), null)
  assert.ok(panel!.find({ testId: 'forget-default' }))
  assert.ok(panel!.find({ testId: 'remove-live' }))
  assert.equal(panel!.find({ testId: 'forget-live' }), null)
  assert.ok(panel!.find({ testId: 'forget-existing:ab' }), 'an existing env still offers Forget')
  assert.equal(panel!.find({ testId: 'remove-existing:ab' }), null)
  // The virtual default (not stored) has neither, whatever `removable` says.
  await panel!.unmount()
  await openEnvs({ 'envs.list': () => ({ envs: [{ ...ENVS[0]!, removable: false, stored: false }], projectEnv: null }) })
  assert.equal(panel!.find({ testId: 'remove-default' }), null)
  assert.equal(panel!.find({ testId: 'forget-default' }), null)
})

test('Envs: Forget of a stranded plugin env asks with the same text plus the reason, then calls envs.forget', async () => {
  const forgot: unknown[] = []
  await openEnvs({
    'envs.list': strandedList,
    'envs.forget': (input: unknown) => {
      forgot.push(input)
      return { ok: true }
    }
  })
  await panel!.press({ testId: 'forget-default' })
  const confirm = panel!.findAll({ type: 'Callout' }).filter((c) => c.props.tone === 'warning')
  assert.ok(confirm.some((c) => c.text.includes('Removes it from the plugin. The folder stays.') && c.text.includes(STRANDED_REASON)))
  assert.deepEqual(forgot, [])
  await panel!.press({ testId: 'forget-confirm' })
  assert.deepEqual(forgot, [{ envId: 'default' }])
})

test('Envs: the reason is only for a plugin env; Forget of an existing env shows the plain text', async () => {
  await openEnvs({ 'envs.list': strandedList })
  await panel!.press({ testId: 'forget-existing:ab' })
  const confirm = panel!.findAll({ type: 'Callout' }).filter((c) => c.props.tone === 'warning')
  assert.ok(confirm.some((c) => c.text.includes('Removes it from the plugin. The folder stays.')))
  assert.equal(confirm.some((c) => c.text.includes(STRANDED_REASON)), false)
})

test('Envs: Remove shows the plan with its warning; Confirm runs it, then the list and checklist reload', async () => {
  const seen: { planned: unknown[]; run: unknown[] } = { planned: [], run: [] }
  let lists = 0
  let checks = 0
  await openEnvs({
    'envs.list': () => {
      lists++
      return { envs: ENVS, projectEnv: null }
    },
    'status.get': () => {
      checks++
      return { rows: UV_OK }
    },
    'envs.planRemove': (input: unknown) => {
      seen.planned.push(input)
      return REMOVE_PLAN
    },
    'plan.run': (input: unknown) => {
      seen.run.push(input)
      return { terminalId: 't1' }
    }
  })
  await panel!.press({ testId: 'remove-default' })
  assert.deepEqual(seen.planned, [{ envId: 'default' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Remove env default')
  assert.ok(JSON.stringify(panel!.tree()).includes("rm -rf -- '/h/envs/default'"))
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'warning' && c.text.includes(REMOVE_WARNING)))
  assert.deepEqual(seen.run, [], 'nothing runs before Confirm')
  const [l0, c0] = [lists, checks]
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(seen.run, [{ id: 'r1' }])
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(lists > l0, 'the env list reloads')
  assert.ok(checks > c0, 'the checklist reloads')
  assert.deepEqual(panel!.refusals, [])
})

test('Envs: a planRemove refusal shows its message and no plan', async () => {
  await openEnvs({
    'envs.planRemove': () => {
      throw hostError('action_failed', 'The env is in use by a running marimo')
    }
  })
  await panel!.press({ testId: 'remove-default' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(
    panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('in use by a running marimo'))
  )
})

test('Envs: Forget asks first (the folder stays), then calls envs.forget and reloads the list and checklist', async () => {
  const forgot: unknown[] = []
  let lists = 0
  let checks = 0
  await openEnvs({
    'envs.list': () => {
      lists++
      return { envs: ENVS, projectEnv: null }
    },
    'status.get': () => {
      checks++
      return { rows: UV_OK }
    },
    'envs.forget': (input: unknown) => {
      forgot.push(input)
      return { ok: true }
    }
  })
  await panel!.press({ testId: 'forget-existing:ab' })
  assert.deepEqual(forgot, [], 'nothing is forgotten before the confirm step')
  assert.ok(panel!.summary().some((l) => l.includes('Removes it from the plugin. The folder stays.')))
  await panel!.press({ testId: 'forget-cancel' })
  assert.deepEqual(forgot, [])
  assert.equal(panel!.find({ testId: 'forget-confirm' }), null)

  await panel!.press({ testId: 'forget-existing:ab' })
  const [l0, c0] = [lists, checks]
  await panel!.press({ testId: 'forget-confirm' })
  assert.deepEqual(forgot, [{ envId: 'existing:ab' }])
  assert.equal(panel!.find({ testId: 'forget-confirm' }), null)
  assert.ok(lists > l0, 'the env list reloads')
  assert.ok(checks > c0, 'the checklist reloads')
  assert.deepEqual(panel!.refusals, [])
})

test('Envs: a forget refusal shows its message', async () => {
  await openEnvs({
    'envs.forget': () => {
      throw hostError('action_failed', 'in use by a running marimo')
    }
  })
  await panel!.press({ testId: 'forget-existing:ab' })
  await panel!.press({ testId: 'forget-confirm' })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('in use')))
})

test('Envs: Remove and Forget are disabled while a forget is in flight', async () => {
  let release!: (v: unknown) => void
  await openEnvs({ 'envs.forget': () => new Promise((r) => (release = r)) })
  await panel!.press({ testId: 'forget-existing:ab' })
  const pressing = panel!.press({ testId: 'forget-confirm' })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(panel!.find({ testId: 'remove-default' })?.props.disabled, true)
  assert.equal(panel!.find({ testId: 'forget-existing:cd' })?.props.disabled, true)
  release({ ok: true })
  await pressing
  assert.notEqual(panel!.find({ testId: 'remove-default' })?.props.disabled, true)
})

// --- the workspace's own .venv ---

const SUGGESTED = { workspaceId: 'w1', path: '/w/.venv', hasMarimo: true }

test('the .venv offer picks it for the workspace, and the override can be undone', async () => {
  const calls: unknown[] = []
  let own: string | null = null
  await openEnvs({
    'envs.list': () => ({ envs: ENVS, projectEnv: null, workspaceEnv: own, suggestion: own === null ? SUGGESTED : null }),
    'envs.useVenv': (input: unknown) => {
      calls.push(input)
      own = 'existing:cd'
      return { env: ENVS[2] }
    },
    'envs.clearForWorkspace': (input: unknown) => {
      calls.push(input)
      own = null
      return { ok: true }
    }
  })
  await panel!.press({ testId: 'use-venv' })
  assert.equal(panel!.find({ testId: 'use-venv' }), null)
  assert.ok(panel!.find({ type: 'Text', text: "This workspace uses open, not the project's env." }))
  assert.ok(panel!.find({ type: 'Collapsible', label: 'Checks for env "open"' }), 'the checklist follows the env in use')
  await panel!.press({ testId: 'clear-workspace-env' })
  assert.ok(panel!.find({ testId: 'use-venv' }))
  assert.deepEqual(calls, [{ workspaceId: 'w1' }, { workspaceId: 'w1' }])
  assert.deepEqual(panel!.warnings, [])
})

test('the Notebooks tab offers the .venv only while the default env would be used, and only with marimo in it', async () => {
  for (const [projectEnv, suggestion, offered] of [
    [null, SUGGESTED, true],
    ['existing:cd', SUGGESTED, false],
    [null, { ...SUGGESTED, hasMarimo: false }, false]
  ] as const) {
    await openEnvs({ 'envs.list': () => ({ envs: ENVS, projectEnv, workspaceEnv: null, suggestion }) })
    await panel!.select({ type: 'Tabs' }, 'notebooks')
    assert.equal(panel!.find({ testId: 'use-venv' }) !== null, offered)
    await panel!.unmount()
  }
})
