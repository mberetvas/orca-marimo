import { assert, afterEach, hostError, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from '../protocol'
import { INSTALLED, INSTALL_PLAN, mountEnvSections, PKGS, timeoutOf } from './test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

const isDisabled = (testId: string) => panel!.find({ testId })?.props.disabled === true
const openEnvSections = async (
  over: Record<string, unknown> = {},
  missing = { envId: 'existing:cd', mode: 'env', missing: [] }
) => {
  panel = await mountEnvSections(over, missing)
  return panel
}

// --- Packages tab: updates, pin, undo ---

const UPDATES = {
  outdated: [
    { name: 'marimo', version: '0.25.2', latest: '0.26.0', heldBackBy: null as string | null },
    { name: 'pandas', version: '2.3.1', latest: '3.0.0', heldBackBy: null as string | null }
  ],
  marimo: { installed: '0.25.2', latest: '0.26.0' },
  olderNotebooks: ['/Users/me/proj/sub/b.py'],
  snapshot: null as { at: number } | null
}
const UPGRADE_PLAN: CommandPlan = {
  id: 'g1',
  title: 'Update 2 packages in open',
  commands: ["'uv' 'pip' 'install' '--no-config' '-p' '/o/.venv' '--upgrade-package' 'marimo' '--upgrade-package' 'pandas' 'marimo' 'pandas'"],
  warnings: ['~ marimo 0.25.2 -> 0.26.0', '~ pandas 2.3.1 -> 3.0.0'],
  envId: 'existing:cd',
  kind: 'upgrade'
}
/** The Packages tab with outdated packages answered. */
const openUpdates = (over: Record<string, unknown> = {}, updates: typeof UPDATES = UPDATES, missing = { envId: 'existing:cd', mode: 'env', missing: [] }) =>
  openEnvSections({ 'updates.list': () => updates, ...over }, missing)
const cellsOf = (key: string) =>
  (panel!.find({ type: 'Table', label: INSTALLED })?.props.rows as { key: string; cells: Record<string, string> }[]).find((r) => r.key === key)?.cells

test('Packages tab asks which packages are outdated for the env it shows', async () => {
  const seen: unknown[] = []
  await openUpdates({
    'updates.list': (input: unknown) => {
      seen.push(input)
      return UPDATES
    }
  })
  assert.deepEqual(seen, [{ envId: 'existing:cd' }])
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Packages tab: an outdated package shows 0.25.2 -> 0.26.0 in its row, an up-to-date one shows nothing', async () => {
  await openUpdates()
  assert.equal(cellsOf('pandas')?.update, '2.3.1 \u2192 3.0.0')
  assert.equal(cellsOf('marimo')?.update, '0.25.2 \u2192 0.26.0')
  assert.equal(cellsOf('polars'), undefined)
  await panel!.unmount()
  await openUpdates({ 'packages.installed': () => ({ packages: [...PKGS, { name: 'polars', version: '1.0' }] }) })
  assert.equal(cellsOf('polars')?.update, '')
})

test('Packages tab: marimo is pinned at the top with its badge and Update marimo plans only marimo', async () => {
  const planned: unknown[] = []
  const ran: unknown[] = []
  await openUpdates({
    'updates.planUpgrade': (input: unknown) => {
      planned.push(input)
      return UPGRADE_PLAN
    },
    'plan.run': (input: unknown) => {
      ran.push(input)
      return { terminalId: 't1' }
    }
  })
  assert.equal(panel!.find({ type: 'Badge', testId: 'marimo-badge' })?.text, '0.25.2 \u2192 0.26.0')
  await panel!.press({ testId: 'update-marimo' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', names: ['marimo'] }])
  assert.equal(timeoutOf(panel!, 'updates.planUpgrade'), 120000, 'the dry run can be slow')
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Update 2 packages in open')
  assert.deepEqual(ran, [], 'nothing runs before Confirm')
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(ran, [{ id: 'g1' }])
})

test('Packages tab: Update all outdated makes one plan with every outdated name and shows its full change list', async () => {
  const planned: unknown[] = []
  await openUpdates({
    'updates.planUpgrade': (input: unknown) => {
      planned.push(input)
      return UPGRADE_PLAN
    }
  })
  await panel!.press({ testId: 'update-all' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', names: ['marimo', 'pandas'] }])
  const warnings = panel!.findAll({ type: 'Callout' }).map((c) => c.text)
  assert.ok(warnings.includes('~ marimo 0.25.2 -> 0.26.0'))
  assert.ok(warnings.includes('~ pandas 2.3.1 -> 3.0.0'))
})

const HELD = {
  ...UPDATES,
  outdated: [UPDATES.outdated[0], { ...UPDATES.outdated[1], heldBackBy: 'marimo (<3)' }]
}

test('Packages tab: an outdated row held back by an installed package says by which', async () => {
  await openUpdates({}, HELD)
  assert.equal(cellsOf('pandas')?.update, '2.3.1 \u2192 3.0.0 (held back by marimo <3)')
  assert.equal(cellsOf('marimo')?.update, '0.25.2 \u2192 0.26.0')
})

test('Packages tab: Update all outdated leaves out the held-back rows and says how many it skipped', async () => {
  const planned: unknown[] = []
  await openUpdates(
    {
      'updates.planUpgrade': (input: unknown) => {
        planned.push(input)
        return UPGRADE_PLAN
      }
    },
    HELD
  )
  assert.equal(panel!.find({ testId: 'update-all' })?.text, 'Update all outdated (1)')
  assert.ok(panel!.find({ type: 'Text', testId: 'held-back-note', text: /1 held back by an installed package: pandas \(marimo <3\)/ }))
  await panel!.press({ testId: 'update-all' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', names: ['marimo'] }])
})

test('Packages tab: when every outdated row is held back, Update all is disabled and the note says why', async () => {
  const allHeld = { ...HELD, outdated: [{ ...HELD.outdated[1] }], marimo: { installed: '0.26.0', latest: '0.26.0' } }
  await openUpdates({}, allHeld)
  assert.equal(isDisabled('update-all'), true)
  assert.ok(panel!.find({ type: 'Text', testId: 'held-back-note', text: /1 held back/ }))
  assert.equal(panel!.find({ testId: 'held-back-note' })?.text.includes('Update all'), false)
})

test('Packages tab: no note about held-back rows when none is held back', async () => {
  await openUpdates()
  assert.equal(panel!.find({ testId: 'held-back-note' }), null)
})

test('Packages tab: with nothing outdated there is no Update marimo and no Update all', async () => {
  await openUpdates({}, { ...UPDATES, outdated: [], marimo: { installed: '0.26.0', latest: '0.26.0' } })
  assert.equal(panel!.find({ testId: 'update-marimo' }), null)
  assert.equal(isDisabled('update-all'), true)
  assert.ok(panel!.find({ type: 'Text', text: /^up to date$/ }))
  assert.ok(panel!.find({ type: 'Text', text: 'marimo 0.26.0' }))
})

test('Packages tab: the notebooks made with an older marimo are named next to the marimo row', async () => {
  await openUpdates()
  assert.ok(panel!.find({ type: 'Text', testId: 'older-notebooks', text: /sub\/b\.py/ }))
  await panel!.unmount()
  await openUpdates({}, { ...UPDATES, olderNotebooks: [] })
  assert.equal(panel!.find({ testId: 'older-notebooks' }), null)
})

test('Packages tab: Undo last update only appears with a snapshot, and plans the undo', async () => {
  await openUpdates()
  assert.equal(panel!.find({ testId: 'undo' }), null)
  await panel!.unmount()
  const planned: unknown[] = []
  await openUpdates(
    {
      'updates.planUndo': (input: unknown) => {
        planned.push(input)
        return { ...UPGRADE_PLAN, id: 'n1', title: 'Undo the last update of open', kind: 'undo' }
      }
    },
    { ...UPDATES, snapshot: { at: 123 } }
  )
  await panel!.press({ testId: 'undo' })
  assert.deepEqual(planned, [{ envId: 'existing:cd' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Undo the last update of open')
})

test('Packages tab: a locked env disables Update marimo, Update all, Undo and Pin', async () => {
  await openUpdates({ 'packages.installed': () => ({ packages: PKGS }) }, { ...UPDATES, snapshot: { at: 1 } }, {
    envId: 'existing:ab',
    mode: 'env',
    missing: []
  })
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  await panel!.type({ label: 'Pin to version' }, '2.0')
  for (const id of ['update-marimo', 'update-all', 'undo', 'pin']) assert.equal(isDisabled(id), true, id)
})

test('Packages tab: a refused upgrade plan shows its message under Updates and no plan', async () => {
  await openUpdates({
    'updates.planUpgrade': () => {
      throw hostError('pip_failed', 'No solution found when resolving dependencies')
    }
  })
  await panel!.press({ testId: 'update-all' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('No solution found')))
})

test('Packages tab: a failing updates check shows its message and still lists the installed packages', async () => {
  await openUpdates({
    'updates.list': () => {
      throw hostError('pip_failed', 'Failed to fetch https://pypi.org/simple/')
    }
  })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('Failed to fetch')))
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
  assert.equal(isDisabled('update-all'), true)
})

test('Packages tab: Pin needs a picked row and a version, plans name and version, and nothing runs before Confirm', async () => {
  const planned: unknown[] = []
  const ran: unknown[] = []
  await openUpdates({
    'updates.planPin': (input: unknown) => {
      planned.push(input)
      return { ...INSTALL_PLAN, id: 'p9', title: 'Pin pandas to 2.0.0 in open' }
    },
    'plan.run': (input: unknown) => {
      ran.push(input)
      return { terminalId: 't1' }
    }
  })
  assert.equal(isDisabled('pin'), true)
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  assert.equal(isDisabled('pin'), true, 'no version yet')
  await panel!.type({ label: 'Pin to version' }, ' 2.0.0 ')
  assert.equal(isDisabled('pin'), false)
  await panel!.press({ testId: 'pin' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', name: 'pandas', version: '2.0.0' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Pin pandas to 2.0.0 in open')
  assert.deepEqual(ran, [])
})

test('Packages tab: choosing another env asks for its updates', async () => {
  const seen: unknown[] = []
  await openUpdates({
    'updates.list': (input: unknown) => {
      seen.push(input)
      return UPDATES
    }
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  assert.deepEqual(seen, [{ envId: 'existing:cd' }, { envId: 'default' }])
})
