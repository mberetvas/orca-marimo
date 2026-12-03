import { assert, afterEach, hostError, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from '../protocol'
import { INSTALLED, mountEnvSections, timeoutOf } from './test-helpers'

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

// --- Packages tab: extras ---

const state = (installed: number, total: number) => (installed >= total ? 'full' : installed === 0 ? 'empty' : 'partial')
const extraOf = (name: string, installed: number, total: number) => ({
  name,
  requires: Array.from({ length: total }, (_, i) => `${name}-dep${i}`),
  installed,
  total,
  state: state(installed, total)
})
const MARIMO_EXTRAS = {
  dist: 'marimo',
  version: '0.26.0',
  extras: [extraOf('sql', 3, 3), extraOf('otel', 1, 4), extraOf('lsp', 0, 2)]
}
const ADD_PLAN: CommandPlan = {
  id: 'x1',
  title: 'Add marimo[lsp] to open',
  commands: ["'uv' 'pip' 'install' '--no-config' '-p' '/o/.venv' 'marimo[lsp]'", "'uv' 'pip' 'check' '--no-config' '-p' '/o/.venv'"],
  warnings: ['Counts are approximate (environment markers are ignored).'],
  envId: 'existing:cd',
  kind: 'install'
}
const openExtras = async (over: Record<string, unknown> = {}) => {
  await openEnvSections({ 'extras.list': () => MARIMO_EXTRAS, ...over })
  await panel!.toggle({ type: 'Collapsible', label: 'Extras' })
}
const chip = (name: string) => panel!.find({ type: 'Badge', testId: `extra-${name}` })

test('Packages tab asks for the extras of marimo by default, for the env it shows', async () => {
  const seen: unknown[] = []
  await openExtras({
    'extras.list': (input: unknown) => {
      seen.push(input)
      return MARIMO_EXTRAS
    }
  })
  assert.deepEqual(seen, [{ envId: 'existing:cd', dist: 'marimo' }])
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Packages tab: each extra is a chip with its count: success when full, warning when partial, neutral when empty', async () => {
  await openExtras()
  assert.equal(chip('sql')?.props.tone, 'success')
  assert.equal(chip('sql')?.text, 'sql 3/3')
  assert.equal(chip('otel')?.props.tone, 'warning')
  assert.equal(chip('otel')?.text, 'otel 1/4')
  assert.equal(chip('lsp')?.props.tone, 'neutral')
  assert.equal(chip('lsp')?.text, 'lsp 0/2')
})

test('Packages tab: Add is on the partial and empty chips only, and plans that extra', async () => {
  const planned: unknown[] = []
  await openExtras({
    'extras.planAdd': (input: unknown) => {
      planned.push(input)
      return ADD_PLAN
    }
  })
  assert.equal(panel!.find({ testId: 'add-extra-sql' }), null)
  assert.ok(panel!.find({ testId: 'add-extra-otel' }))
  await panel!.press({ testId: 'add-extra-lsp' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', dist: 'marimo', extra: 'lsp' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Add marimo[lsp] to open')
  assert.ok(panel!.find({ type: 'Callout', text: /Counts are approximate/ }))
})

test('Packages tab: selecting an installed package shows its extras instead of marimo', async () => {
  const seen: unknown[] = []
  await openExtras({
    'extras.list': (input: { dist: string }) => {
      seen.push(input)
      return input.dist === 'pandas' ? { dist: 'pandas', version: '2.3.1', extras: [extraOf('excel', 0, 2)] } : MARIMO_EXTRAS
    }
  })
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  assert.deepEqual(seen, [
    { envId: 'existing:cd', dist: 'marimo' },
    { envId: 'existing:cd', dist: 'pandas' }
  ])
  assert.equal(chip('excel')?.text, 'excel 0/2')
  assert.equal(chip('sql'), null)
  assert.ok(panel!.find({ type: 'Text', text: /pandas/ }))
  await panel!.selectRows({ label: INSTALLED }, [])
  assert.equal(chip('sql')?.text, 'sql 3/3', 'no selection goes back to marimo')
})

test('Packages tab: a package that is not installed says to install it first, with no chips', async () => {
  await openExtras({ 'extras.list': () => ({ dist: 'marimo', error: 'not_installed' }) })
  assert.ok(panel!.find({ type: 'Text', text: /Install the package first to see its extras/ }))
  assert.equal(panel!.findAll({ type: 'Badge' }).filter((b) => /\d+\/\d+/.test(b.text)).length, 0)
})

test('Packages tab: a package without extras says so', async () => {
  await openExtras({ 'extras.list': () => ({ dist: 'marimo', version: '1', extras: [] }) })
  assert.ok(panel!.find({ type: 'Text', text: /has no extras/ }))
})

test('Packages tab: a failing extras lookup shows its message in a danger callout and the rest still works', async () => {
  await openExtras({
    'extras.list': () => {
      throw hostError('pip_failed', 'Could not read the extras of marimo: boom')
    }
  })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('boom')))
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
})

test('Packages tab: a refused extras plan shows its message under Extras and no plan', async () => {
  await openExtras({
    'extras.planAdd': () => {
      throw hostError('env_locked', 'Env "open" is locked')
    }
  })
  await panel!.press({ testId: 'add-extra-lsp' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('is locked')))
})

test('Packages tab: a locked env disables Add on the extras chips', async () => {
  await openEnvSections({ 'extras.list': () => MARIMO_EXTRAS }, { envId: 'existing:ab', mode: 'env', missing: [] })
  await panel!.toggle({ type: 'Collapsible', label: 'Extras' })
  assert.equal(isDisabled('add-extra-lsp'), true)
  assert.equal(isDisabled('add-extra-otel'), true)
})
