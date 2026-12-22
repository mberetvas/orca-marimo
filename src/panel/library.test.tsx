import { assert, afterEach, hostError, mount, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from '../protocol'
import * as panelModule from '../panel'
import { set } from 'orca'
import { activeTab } from './nav'
import { loadPackages } from './packages'
import { A, hostWith, LIB, LIB_STATUS, nb, NOTEBOOKS, TABLE, timeoutOf } from './test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

// ---- the notebook library ----

const LIB_NB = nb(`${LIB}/l.py`, { workspaceId: null, workspaceName: null, projectName: null, source: 'library' })
const libraryHost = (over: Record<string, unknown> = {}) =>
  hostWith({
    'notebooks.list': () => ({ notebooks: [LIB_NB], truncated: false }),
    ...over
  })
const COPY_PLAN: CommandPlan = {
  id: 'c1',
  title: 'Copy a.py',
  commands: [`copy /Users/me/proj/a.py \u2192 ${LIB}/a.py`],
  warnings: ['Relative data paths and local imports can break after a copy.'],
  kind: 'copy',
  copy: { src: '/Users/me/proj/a.py', dest: `${LIB}/a.py` }
}

test('the library view has a New notebook input; the project views do not', async () => {
  panel = await mount(panelModule, { host: libraryHost() })
  assert.equal(panel.find({ type: 'Input', label: 'New notebook' }), null)
  await panel.select({ label: 'Source' }, 'project')
  assert.equal(panel.find({ type: 'Input', label: 'New notebook' }), null)
  await panel.select({ label: 'Source' }, 'library')
  assert.ok(panel.find({ type: 'Input', label: 'New notebook' }))
  await panel.select({ label: 'Source' }, 'all')
  assert.ok(panel.find({ type: 'Input', label: 'New notebook' }))
})

test('New notebook: an invalid name is explained and cannot be sent, a valid one creates and reloads', async () => {
  const seen: unknown[] = []
  let lists = 0
  panel = await mount(panelModule, {
    host: libraryHost({
      'notebooks.list': () => {
        lists++
        return { notebooks: [LIB_NB], truncated: false }
      },
      'library.new': (input: unknown) => {
        seen.push(input)
        return { path: `${LIB}/scratch.py`, url: 'http://localhost:2718', port: 2718, warning: null }
      }
    })
  })
  await panel.select({ label: 'Source' }, 'library')
  assert.equal(panel.find({ type: 'Button', text: 'New' })?.props.disabled, true, 'empty name')
  await panel.type({ label: 'New notebook' }, 'my nb')
  assert.equal(panel.find({ type: 'Button', text: 'New' })?.props.disabled, true)
  assert.ok(panel.find({ text: 'Use letters, digits, - and _, starting with a letter or digit' }))
  await panel.type({ label: 'New notebook' }, 'scratch', { replace: true })
  assert.equal(panel.find({ text: 'Use letters, digits, - and _, starting with a letter or digit' }), null)
  const before = lists
  await panel.press({ text: 'New' })
  assert.deepEqual(seen, [{ name: 'scratch' }])
  assert.equal(timeoutOf(panel, 'library.new'), 120000)
  assert.ok(lists > before, 'the list is loaded again')
  assert.equal(panel.find({ type: 'Input', label: 'New notebook' })?.props.value, '', 'the name is cleared')
  assert.deepEqual(panel.refusals, [])
})

test('New notebook: a failing request shows its message and keeps the name', async () => {
  panel = await mount(panelModule, {
    host: libraryHost({
      'library.new': () => {
        throw hostError('exists', '/lib/scratch.py already exists')
      }
    })
  })
  await panel.select({ label: 'Source' }, 'library')
  await panel.type({ label: 'New notebook' }, 'scratch')
  await panel.press({ text: 'New' })
  assert.ok(panel.findAll({ type: 'Callout' }).some((c) => c.text.includes('already exists')))
  assert.equal(panel.find({ type: 'Input', label: 'New notebook' })?.props.value, 'scratch')
})

test('Copy to library: a project row plans a copy into the library path, then Confirm copies and reloads', async () => {
  const seen: { plan?: unknown; run?: unknown } = {}
  let lists = 0
  panel = await mount(panelModule, {
    host: hostWith({
      'notebooks.list': () => {
        lists++
        return { notebooks: NOTEBOOKS, truncated: false }
      },
      'library.planCopy': (input: unknown) => {
        seen.plan = input
        return COPY_PLAN
      },
      'plan.run': (input: unknown) => {
        seen.run = input
        return { terminalId: null }
      }
    })
  })
  assert.equal(panel.find({ type: 'Button', text: 'Copy to library' }), null, 'no row selected')
  await panel.selectRows({ label: TABLE }, ['/Users/me/proj/a.py'])
  assert.equal(panel.find({ type: 'Button', text: 'Copy to project' }), null)
  await panel.press({ text: 'Copy to library' })
  assert.deepEqual(seen.plan, { src: '/Users/me/proj/a.py', destDir: LIB })
  assert.equal(panel.find({ type: 'Card' })?.label, 'Copy a.py')
  assert.ok(JSON.stringify(panel.tree()).includes('\u2192'))
  assert.equal(seen.run, undefined, 'nothing is copied before Confirm')
  const before = lists
  await panel.press({ text: 'Confirm' })
  assert.deepEqual(seen.run, { id: 'c1' })
  assert.ok(panel.summary().some((l) => l.includes('Copied')))
  assert.ok(!panel.summary().some((l) => l.includes('Running in terminal')))
  assert.ok(lists > before, 'the list is loaded again')
  assert.deepEqual(panel.refusals, [])
})

test('Copy to project: a library row offers a Select of workspaces and plans into the chosen one', async () => {
  const seen: unknown[] = []
  panel = await mount(panelModule, {
    host: libraryHost({
      'library.planCopy': (input: unknown) => {
        seen.push(input)
        return { ...COPY_PLAN, warnings: [...COPY_PLAN.warnings, 'This writes into a project.'] }
      }
    })
  })
  await panel.select({ label: 'Source' }, 'library')
  assert.equal(panel.find({ type: 'Select', label: 'Target workspace' }), null, 'no row selected')
  await panel.selectRows({ label: 'Notebooks: Library' }, [`${LIB}/l.py`])
  assert.equal(panel.find({ type: 'Button', text: 'Copy to library' }), null)
  const select = panel.find({ type: 'Select', label: 'Target workspace' })
  assert.deepEqual(select?.props.options, [
    { value: 'w1', label: 'proj / main' },
    { value: 'w2', label: 'other / feat' }
  ])
  await panel.press({ text: 'Copy to project' })
  await panel.select({ label: 'Target workspace' }, 'w2')
  await panel.press({ text: 'Copy to project' })
  assert.deepEqual(seen, [
    { src: `${LIB}/l.py`, destDir: '/Users/me/proj' },
    { src: `${LIB}/l.py`, destDir: '/Users/me/other' }
  ])
  assert.ok(panel.findAll({ type: 'Callout' }).some((c) => c.text === 'This writes into a project.'))
})

test('a planCopy failure shows its message and no plan', async () => {
  panel = await mount(panelModule, {
    host: hostWith({
      'library.planCopy': () => {
        throw hostError('exists', `${LIB}/a.py already exists`)
      }
    })
  })
  await panel.selectRows({ label: TABLE }, ['/Users/me/proj/a.py'])
  await panel.press({ text: 'Copy to library' })
  assert.equal(panel.find({ type: 'Card' }), null)
  assert.ok(panel.findAll({ type: 'Callout' }).some((c) => c.text.includes('already exists')))
})

test('Add library to Orca and Version with git show when not done, and plan on press', async () => {
  const seen: string[] = []
  panel = await mount(panelModule, {
    host: libraryHost({
      'library.planRegister': () => {
        seen.push('register')
        return { id: 'r1', title: 'Add the notebook library to Orca', commands: ["'orca' 'repo' 'add'"], warnings: [], kind: 'repo-add' }
      },
      'library.planGitInit': () => {
        seen.push('git')
        return { id: 'g1', title: 'Version the notebook library with git', commands: ["'git' 'init'"], warnings: [], kind: 'git-init' }
      }
    })
  })
  assert.equal(panel.find({ type: 'Button', text: 'Add library to Orca' }), null, 'not in the Projects view')
  await panel.select({ label: 'Source' }, 'library')
  await panel.press({ text: 'Add library to Orca' })
  assert.equal(panel.find({ type: 'Card' })?.label, 'Add the notebook library to Orca')
  await panel.press({ text: 'Cancel' })
  await panel.press({ text: 'Version with git' })
  assert.equal(panel.find({ type: 'Card' })?.label, 'Version the notebook library with git')
  assert.deepEqual(seen, ['register', 'git'])
})

test('the setup buttons are hidden once the library is registered and under git', async () => {
  panel = await mount(panelModule, {
    host: libraryHost({ 'library.status': () => ({ path: LIB, registered: true, git: true }) })
  })
  await panel.select({ label: 'Source' }, 'library')
  assert.equal(panel.find({ type: 'Button', text: 'Add library to Orca' }), null)
  assert.equal(panel.find({ type: 'Button', text: 'Version with git' }), null)
})

test('a planRegister failure (no Orca CLI) shows its message', async () => {
  panel = await mount(panelModule, {
    host: libraryHost({
      'library.planRegister': () => {
        throw hostError('orca_missing', 'The Orca CLI was not found')
      }
    })
  })
  await panel.select({ label: 'Source' }, 'library')
  await panel.press({ text: 'Add library to Orca' })
  assert.equal(panel.find({ type: 'Card' }), null)
  assert.ok(panel.findAll({ type: 'Callout' }).some((c) => c.text.includes('Orca CLI was not found')))
})

test('New notebook: when marimo fails to start, the file it created is listed and Running is loaded again', async () => {
  let created = false
  let runtimes = 0
  panel = await mount(panelModule, {
    host: libraryHost({
      'notebooks.list': () => ({
        notebooks: created ? [LIB_NB, { ...LIB_NB, path: `${LIB}/scratch.py` }] : [LIB_NB],
        truncated: false
      }),
      'runtimes.list': () => {
        runtimes++
        return { rows: [] }
      },
      'library.new': () => {
        created = true
        throw hostError('start_failed', 'marimo did not start')
      }
    })
  })
  await panel.select({ label: 'Source' }, 'library')
  await panel.type({ label: 'New notebook' }, 'scratch')
  const before = runtimes
  await panel.press({ text: 'New' })
  assert.deepEqual(panel.rowsOf({ label: 'Notebooks: Library' }), [`${LIB}/l.py`, `${LIB}/scratch.py`])
  assert.ok(runtimes > before)
  assert.ok(panel.findAll({ type: 'Callout' }).some((c) => c.text.includes('marimo did not start')))
})

test('New notebook: switching to Packages while marimo starts shows the new notebook scan, not the old rows', async () => {
  const created = `${LIB}/scratch.py`
  const scans: string[] = []
  const planned: unknown[] = []
  let during: unknown = 'not sampled'
  const missingFor = (name: string) => ({
    module: name,
    guess: name,
    pypi: `https://pypi.org/project/${name}/`,
    optional: false,
    locations: [{ file: A, line: 1 }]
  })
  panel = await mount(panelModule, {
    host: libraryHost({
      'notebooks.list': () => ({ notebooks: [NOTEBOOKS[0]!], truncated: false }),
      'packages.missing': (input: { notebook: string }) => {
        scans.push(input.notebook)
        return { envId: 'default', mode: 'sandbox', missing: [missingFor(input.notebook === A ? 'dlt' : 'polars')] }
      },
      'packages.planInlineDep': (input: unknown) => (planned.push(input), { ...COPY_PLAN, kind: 'inline-dep' }),
      'library.new': async () => {
        // The user switches to Packages before marimo has started.
        set(activeTab, 'packages')
        void loadPackages()
        await new Promise((resolve) => setTimeout(resolve, 30))
        during = [...scans]
        return { path: created }
      }
    })
  })
  await panel.selectRows({ label: TABLE }, [A])
  await panel.select({ label: 'Source' }, 'library')
  await panel.type({ label: 'New notebook' }, 'scratch')
  await panel.press({ text: 'New' })
  await panel.settled()
  assert.deepEqual(during, [A], 'the old notebook was scanned while marimo started')
  assert.deepEqual(scans, [A, created])
  assert.ok(panel.find({ type: 'Text', text: 'scratch.py' }))
  assert.equal(panel.find({ testId: 'install-dlt' }), null)
  await panel.press({ testId: 'install-polars' })
  assert.deepEqual(planned, [{ notebook: created, packages: ['polars'] }])
})
