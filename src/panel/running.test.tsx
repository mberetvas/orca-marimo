import { assert, afterEach, hostError, mount, test, type TestPanel } from 'orca/testing'
import type { RuntimeRow } from '../protocol'
import * as panelModule from '../panel'
import { hostWith, OPENED, TABLE, timeoutOf } from './test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

const runtime = (port: number, extra: Partial<RuntimeRow> = {}): RuntimeRow => ({
  port,
  pid: 100 + port,
  notebook: `/Users/me/proj/nb${port}.py`,
  owned: true,
  url: `http://localhost:${port}/`,
  terminalId: `t${port}`,
  startedAt: 1,
  state: 'running',
  ...extra
})
const RUNNING = [runtime(2718), runtime(2719, { owned: false, url: null, terminalId: null, startedAt: null })]
const RUN_TABLE = 'Running marimo servers'

const openRunning = async (over: Record<string, unknown> = {}) => {
  panel = await mount(panelModule, {
    host: hostWith({ 'runtimes.list': () => ({ rows: RUNNING }), ...over })
  })
  await panel.select({ type: 'Tabs' }, 'running')
  return panel
}
const enabled = (text: string) => panel!.find({ type: 'Button', text })?.props.disabled !== true

test('Running tab lists one row per server: file name, port and state, foreign rows say cannot open', async () => {
  await openRunning()
  assert.deepEqual(panel!.rowsOf({ label: RUN_TABLE }), ['2718', '2719'])
  const rows = panel!.find({ label: RUN_TABLE })?.props.rows as { cells: Record<string, unknown> }[]
  assert.deepEqual(rows.map((r) => r.cells), [
    { notebook: 'nb2718.py', port: 2718, state: 'running' },
    { notebook: 'nb2719.py', port: 2719, state: 'running, cannot open (no token)' }
  ])
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Running tab: Open and Stop are enabled for an owned row only', async () => {
  await openRunning()
  assert.equal(enabled('Open'), false)
  assert.equal(enabled('Stop'), false)
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  assert.equal(enabled('Open'), true)
  assert.equal(enabled('Stop'), true)
  await panel!.selectRows({ label: RUN_TABLE }, ['2719'])
  assert.equal(enabled('Open'), false)
  assert.equal(enabled('Stop'), false)
  assert.ok(panel!.find({ text: 'running, cannot open (no token)' }))
})

test('Running tab: Open reopens the selected server by port', async () => {
  const seen: unknown[] = []
  await openRunning({
    'runtime.reopen': (input: unknown) => {
      seen.push(input)
      return { ok: true }
    }
  })
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  await panel!.press({ text: 'Open' })
  assert.deepEqual(seen, [{ port: 2718 }])
  assert.equal(timeoutOf(panel!, 'runtime.reopen'), 120000, 'a reopen can wait on orca tab create')
  assert.equal(panel!.find({ type: 'Callout' }), null)
})

test('Running tab: Stop stops the server and then lists again', async () => {
  const seen: unknown[] = []
  let stopped = false
  await openRunning({
    'runtimes.list': () => ({ rows: stopped ? [RUNNING[1]!] : RUNNING }),
    'runtime.stop': (input: unknown) => {
      seen.push(input)
      stopped = true
      return { ok: true }
    }
  })
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  await panel!.press({ text: 'Stop' })
  assert.deepEqual(seen, [{ port: 2718 }])
  assert.deepEqual(panel!.rowsOf({ label: RUN_TABLE }), ['2719'])
  assert.equal(enabled('Stop'), false, 'nothing is selected afterwards')
})

test('Running tab: a failed Stop or Open shows its message in a danger callout', async () => {
  await openRunning({
    'runtime.stop': () => {
      throw hostError('not_owned', 'The marimo on port 2718 was not started by this plugin.')
    },
    'runtime.reopen': () => {
      throw hostError('action_failed', 'the browser tab did not open')
    }
  })
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  await panel!.press({ text: 'Stop' })
  assert.equal(panel!.find({ type: 'Callout' })?.props.tone, 'danger')
  assert.ok(panel!.summary().some((l) => l.includes('was not started by this plugin')))
  await panel!.press({ text: 'Open' })
  assert.ok(panel!.summary().some((l) => l.includes('the browser tab did not open')))
})

test('Running tab: a Spinner shows while Stop runs', async () => {
  let during: unknown = null
  await openRunning({
    'runtime.stop': async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      during = panel?.find({ type: 'Spinner' }) ?? null
      return { ok: true }
    }
  })
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  await panel!.press({ text: 'Stop' })
  assert.ok(during, 'the Spinner was drawn while the request ran')
  assert.equal(panel!.find({ type: 'Spinner' }), null)
})

test('Running tab: Refresh, workspace.changed and opening the tab each list again', async () => {
  let calls = 0
  panel = await mount(panelModule, {
    host: hostWith({
      'runtimes.list': () => {
        calls++
        return { rows: RUNNING }
      }
    })
  })
  const start = calls
  assert.ok(start >= 1, 'listed when the panel loads')
  await panel.emit('workspace.changed', { context: null })
  assert.equal(calls, start + 1)
  await panel.select({ type: 'Tabs' }, 'running')
  assert.equal(calls, start + 2)
  await panel.press({ label: 'Refresh' })
  assert.equal(calls, start + 3)
})

test('Running tab refreshes right after a successful Open from the Notebooks tab', async () => {
  let calls = 0
  panel = await mount(panelModule, {
    host: hostWith({
      'runtimes.list': () => {
        calls++
        return { rows: [] }
      },
      'notebook.open': () => OPENED
    })
  })
  const before = calls
  await panel.activateRow({ label: TABLE }, '/Users/me/proj/a.py')
  assert.equal(calls, before + 1)
})

test('Running tab shows a failing list in a danger callout and an empty list as a note', async () => {
  await openRunning({
    'runtimes.list': () => {
      throw hostError('action_failed', 'Could not list processes: ps failed')
    }
  })
  assert.equal(panel!.find({ type: 'Callout' })?.props.tone, 'danger')
  assert.ok(panel!.summary().some((l) => l.includes('Could not list processes')))
  await panel!.unmount()
  await openRunning({ 'runtimes.list': () => ({ rows: [] }) })
  assert.equal(panel!.find({ type: 'EmptyState' })?.label, 'No marimo servers running')
})

for (const [button, request] of [['Open', 'runtime.reopen'], ['Stop', 'runtime.stop']] as const) {
  test(`Running tab: a failed ${button} lists again, keeps the error and unselects a row that is gone`, async () => {
    let rows = RUNNING
    await openRunning({
      'runtimes.list': () => ({ rows }),
      [request]: () => {
        rows = [RUNNING[1]!]
        throw hostError('not_owned', 'The marimo on port 2718 is no longer running.')
      }
    })
    await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
    await panel!.press({ text: button })
    assert.deepEqual(panel!.rowsOf({ label: RUN_TABLE }), ['2719'])
    assert.ok(panel!.summary().some((l) => l.includes('is no longer running')))
    assert.equal(enabled('Open'), false)
    assert.equal(enabled('Stop'), false)
    // A server that later gets the same port is not selected.
    rows = RUNNING
    await panel!.press({ label: 'Refresh' })
    assert.deepEqual(panel!.find({ label: RUN_TABLE })?.props.selected, [])
  })
}

test('Pair with agent is offered for an owned running server and starts the chosen agent', async () => {
  const seen: unknown[] = []
  await openRunning({ 'runtime.pair': (input: unknown) => (seen.push(input), { terminalId: 't9' }) })
  assert.equal(panel!.find({ testId: 'pair' }), null)
  await panel!.selectRows({ label: RUN_TABLE }, ['2719'])
  assert.equal(panel!.find({ testId: 'pair' }), null, 'not for a foreign server')
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  assert.ok(panel!.find({ type: 'Text', text: /run code in the notebook/ }))
  await panel!.select({ type: 'Select', label: 'Agent' }, 'codex')
  await panel!.press({ testId: 'pair' })
  assert.deepEqual(seen, [{ port: 2718, agent: 'codex' }])
  assert.ok(panel!.find({ type: 'Callout', text: /Codex is starting/ }))
  assert.deepEqual(panel!.warnings, [])
  assert.deepEqual(panel!.refusals, [])
})

test('a refused pairing shows why', async () => {
  await openRunning({
    'runtime.pair': () => {
      throw hostError('pair_unavailable', 'The marimo in env "x" has no "pair" command.')
    }
  })
  await panel!.selectRows({ label: RUN_TABLE }, ['2718'])
  await panel!.press({ testId: 'pair' })
  assert.ok(panel!.find({ type: 'Callout', text: /has no "pair" command/ }))
})
