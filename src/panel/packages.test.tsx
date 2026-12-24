import { assert, afterEach, hostError, mount, test, type TestPanel } from 'orca/testing'
import type { CommandPlan } from '../protocol'
import * as panelModule from '../panel'
import { requestPlan } from './plan'
import { A, envHost, ENVS, hostWith, INSTALLED, INSTALL_PLAN, NO_UPDATES, OPENED, PKGS, TABLE, timeoutOf } from './test-helpers'

let panel: TestPanel | undefined
afterEach(async () => {
  await panel?.unmount()
  panel = undefined
})

const openPackages = async (
  over: Record<string, unknown> = {},
  missing = { envId: 'existing:cd', mode: 'env', missing: [DLT, CV2] }
) => {
  panel = await mount(panelModule, {
    host: envHost({ 'packages.missing': () => missing, ...over })
  })
  await panel.selectRows({ label: TABLE }, [A])
  await panel.select({ type: 'Tabs' }, 'packages')
  return panel
}
const openEnvSections = (
  over: Record<string, unknown> = {},
  missing = { envId: 'existing:cd', mode: 'env', missing: [] }
) => openPackages({ 'packages.installed': () => ({ packages: PKGS }), ...over }, missing)

const DLT = {
  module: 'dlt',
  guess: 'dlt',
  pypi: 'https://pypi.org/project/dlt/',
  optional: false,
  locations: [
    { file: A, line: 10 },
    { file: A, line: 20 }
  ]
}
const CV2 = {
  module: 'cv2',
  guess: 'opencv-python',
  pypi: 'https://pypi.org/project/opencv-python/',
  optional: true,
  locations: [{ file: A, line: 3 }]
}

test('Packages tab asks for a notebook first and scans nothing', async () => {
  let scans = 0
  panel = await mount(panelModule, {
    host: envHost({
      'packages.missing': () => {
        scans++
        return { envId: 'default', mode: 'env', missing: [] }
      }
    })
  })
  await panel.select({ type: 'Tabs' }, 'packages')
  assert.ok(panel.find({ type: 'Text', text: /Select a notebook in the Notebooks tab/ }))
  assert.equal(scans, 0)
})

test('Packages tab scans the picked notebook and lists one row per module with an editable guess', async () => {
  const seen: unknown[] = []
  await openPackages({
    'packages.missing': (input: unknown) => {
      seen.push(input)
      return { envId: 'existing:cd', mode: 'env', missing: [DLT, CV2] }
    }
  })
  assert.deepEqual(seen, [{ notebook: A }])
  assert.equal(panel!.find({ type: 'Input', label: 'Package for dlt' })?.props.value, 'dlt')
  assert.equal(panel!.find({ type: 'Input', label: 'Package for cv2' })?.props.value, 'opencv-python')
  assert.equal(panel!.find({ type: 'Link', text: 'PyPI', testId: 'pypi-dlt' })?.props.href, 'https://pypi.org/project/dlt/')
  assert.ok(panel!.find({ testId: 'where-dlt', text: /10.*20/ }))
  // Not optional: red. Optional: the neutral "optional?" badge instead.
  assert.equal(panel!.find({ type: 'Badge', testId: 'state-dlt' })?.props.tone, 'danger')
  assert.equal(panel!.find({ type: 'Badge', testId: 'state-cv2' })?.text, 'optional?')
  assert.notEqual(panel!.find({ type: 'Badge', testId: 'state-cv2' })?.props.tone, 'danger')
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Packages tab: Install plans the edited name and shows the plan; nothing runs before Confirm', async () => {
  const planned: unknown[] = []
  const ran: unknown[] = []
  await openPackages({
    'packages.planInstall': (input: unknown) => {
      planned.push(input)
      return INSTALL_PLAN
    },
    'plan.run': (input: unknown) => {
      ran.push(input)
      return { terminalId: 't1' }
    }
  })
  await panel!.type({ label: 'Package for dlt' }, 'dlt[postgres]', { replace: true })
  await panel!.press({ testId: 'install-dlt' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', packages: ['dlt[postgres]'] }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Install dlt into proj/.venv')
  assert.deepEqual(ran, [])
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(ran, [{ id: 'i1' }])
})

test('Packages tab: the PyPI link follows the edited name', async () => {
  await openPackages()
  await panel!.type({ label: 'Package for dlt' }, 'dlt-fork', { replace: true })
  assert.equal(panel!.find({ testId: 'pypi-dlt' })?.props.href, 'https://pypi.org/project/dlt-fork/')
})

test('Packages tab: the PyPI link uses the bare name, without extras or version specifiers', async () => {
  await openPackages()
  for (const typed of ['dlt[postgres]', 'dlt[postgres,duckdb]>=1.0', 'dlt==1.2', ' dlt ~= 1.0 ']) {
    await panel!.type({ label: 'Package for dlt' }, typed, { replace: true })
    assert.equal(panel!.find({ testId: 'pypi-dlt' })?.props.href, 'https://pypi.org/project/dlt/', typed)
  }
  await panel!.type({ label: 'Package for dlt' }, '', { replace: true })
  assert.equal(panel!.find({ testId: 'pypi-dlt' })?.props.href, 'https://pypi.org/project/dlt/', 'empty falls back to the guess')
})

test('Packages tab: a namespace package row shows its hint, an empty box and no installable name', async () => {
  const NS = {
    module: 'google.cloud',
    guess: '',
    pypi: 'https://pypi.org/search/?q=google.cloud',
    hint: 'Namespace package: install the specific google-cloud-… package',
    optional: false,
    locations: [{ file: A, line: 4 }]
  }
  const planned: unknown[] = []
  await openPackages(
    { 'packages.planInstall': (input: unknown) => (planned.push(input), INSTALL_PLAN) },
    { envId: 'existing:cd', mode: 'env', missing: [NS, DLT] }
  )
  assert.equal(panel!.find({ type: 'Input', label: 'Package for google.cloud' })?.props.value, '')
  assert.ok(panel!.find({ testId: 'hint-google.cloud', text: /Namespace package: install the specific google-cloud-… package/ }))
  assert.equal(panel!.find({ testId: 'pypi-google.cloud' })?.props.href, 'https://pypi.org/search/?q=google.cloud')
  assert.equal(panel!.find({ testId: 'install-google.cloud' })?.props.disabled, true)
  assert.ok(!panel!.find({ testId: 'hint-dlt' }), 'a row with a guess shows no hint')
  await panel!.type({ label: 'Package for google.cloud' }, 'google-cloud-bigquery', { replace: true })
  assert.equal(panel!.find({ testId: 'install-google.cloud' })?.props.disabled, false)
  await panel!.press({ testId: 'install-google.cloud' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', packages: ['google-cloud-bigquery'] }])
})

test('Packages tab: edited guesses survive switching tabs and back', async () => {
  await openPackages()
  await panel!.type({ label: 'Package for dlt' }, 'dlt[postgres]', { replace: true })
  await panel!.select({ type: 'Tabs' }, 'running')
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(panel!.find({ type: 'Input', label: 'Package for dlt' })?.props.value, 'dlt[postgres]')
  await panel!.press({ label: 'Rescan' })
  assert.equal(panel!.find({ type: 'Input', label: 'Package for dlt' })?.props.value, 'dlt[postgres]')
})

test('Packages tab: edited guesses are dropped when another notebook is picked', async () => {
  await openPackages()
  await panel!.type({ label: 'Package for dlt' }, 'dlt[postgres]', { replace: true })
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  await panel!.selectRows({ label: TABLE }, ['/Users/me/proj/sub/b.py'])
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(panel!.find({ type: 'Input', label: 'Package for dlt' })?.props.value, 'dlt')
})

test('Packages tab: edited guesses are dropped when the notebook now resolves to another env', async () => {
  let envId = 'existing:cd'
  await openPackages({
    'packages.missing': () => ({ envId, mode: 'env', missing: [DLT] })
  })
  await panel!.type({ label: 'Package for dlt' }, 'dlt[postgres]', { replace: true })
  envId = 'default'
  await panel!.select({ type: 'Tabs' }, 'running')
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(panel!.find({ type: 'Input', label: 'Package for dlt' })?.props.value, 'dlt')
})

test('Packages tab: a locked env disables Install and shows a locked badge', async () => {
  let planned = 0
  await openPackages(
    {
      'packages.planInstall': () => {
        planned++
        return INSTALL_PLAN
      }
    },
    { envId: 'existing:ab', mode: 'env', missing: [DLT] }
  )
  assert.equal(panel!.find({ testId: 'install-dlt' })?.props.disabled, true)
  assert.ok(panel!.find({ type: 'Badge', text: 'locked' }))
  assert.equal(planned, 0)
})

test('Packages tab: an unlocked env enables Install and shows no locked badge', async () => {
  await openPackages()
  assert.notEqual(panel!.find({ testId: 'install-dlt' })?.props.disabled, true)
  assert.equal(panel!.find({ type: 'Badge', text: 'locked' }), null)
})

test('Packages tab: a sandbox notebook plans an inline dependency, and the lock does not apply', async () => {
  const planned: unknown[] = []
  await openPackages(
    {
      'packages.planInlineDep': (input: unknown) => {
        planned.push(input)
        return {
          id: 'd1',
          title: 'Add dlt to the notebook',
          commands: ["'uv' 'add' '--no-config' '--script' '/Users/me/proj/a.py' 'dlt'"],
          warnings: ['This edits the notebook file.'],
          kind: 'inline-dep'
        }
      }
    },
    { envId: 'existing:ab', mode: 'sandbox', missing: [DLT] }
  )
  assert.notEqual(panel!.find({ testId: 'install-dlt' })?.props.disabled, true)
  assert.equal(panel!.find({ type: 'Badge', text: 'locked' }), null)
  await panel!.press({ testId: 'install-dlt' })
  assert.deepEqual(planned, [{ notebook: A, packages: ['dlt'] }])
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.text.includes('This edits the notebook file.')))
})

test('Packages tab: nothing missing says so', async () => {
  await openPackages({}, { envId: 'default', mode: 'env', missing: [] })
  assert.ok(panel!.find({ type: 'Text', text: /Nothing is missing/ }))
  assert.equal(panel!.find({ type: 'Input', label: /Package for/ }), null)
})

test('Packages tab: a failing scan and a failing plan show their messages in danger callouts', async () => {
  await openPackages({
    'packages.missing': () => {
      throw hostError('scan_failed', '/p/a.py:2: SyntaxError: bad')
    }
  })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('SyntaxError: bad')))
  await panel!.unmount()
  await openPackages({
    'packages.planInstall': () => {
      throw hostError('invalid_name', 'Package names cannot be empty')
    }
  })
  await panel!.press({ testId: 'install-dlt' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('cannot be empty')))
})

test('Packages tab: Rescan scans again, and opening the tab scans the picked notebook again', async () => {
  let scans = 0
  await openPackages({
    'packages.missing': () => {
      scans++
      return { envId: 'existing:cd', mode: 'env', missing: [DLT] }
    }
  })
  const start = scans
  await panel!.press({ label: 'Rescan' })
  assert.equal(scans, start + 1)
  await panel!.select({ type: 'Tabs' }, 'running')
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(scans, start + 2)
})

test('the marimo-only warning link scans the notebook that was just opened', async () => {
  const seen: unknown[] = []
  panel = await mount(panelModule, {
    host: hostWith({
      'notebook.open': () => ({ ...OPENED, warning: 'marimo-only' }),
      'packages.missing': (input: unknown) => {
        seen.push(input)
        return { envId: 'default', mode: 'env', missing: [DLT] }
      }
    })
  })
  await panel.activateRow({ label: TABLE }, '/Users/me/proj/sub/b.py')
  await panel.press({ text: 'Install missing' })
  assert.equal(panel.valueOf({ type: 'Tabs' }), 'packages')
  assert.deepEqual(seen, [{ notebook: '/Users/me/proj/sub/b.py' }])
})

// --- Packages tab: installed, add by name, install from file, health ---

const UNINSTALL_PLAN: CommandPlan = {
  id: 'u1',
  title: 'Uninstall pandas from open',
  commands: ["'uv' 'pip' 'uninstall' '--no-config' '-p' '/o/.venv' 'pandas'"],
  warnings: ['Removes pandas from the env'],
  envId: 'existing:cd',
  kind: 'uninstall'
}
const isDisabled = (testId: string) => panel!.find({ testId })?.props.disabled === true

test('Packages tab lists the installed packages of the notebook env, one row per package', async () => {
  const seen: unknown[] = []
  await openEnvSections({
    'packages.installed': (input: unknown) => {
      seen.push(input)
      return { packages: PKGS }
    }
  })
  assert.deepEqual(seen, [{ envId: 'existing:cd' }])
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'existing:cd')
  assert.deepEqual(panel!.refusals, [])
  assert.deepEqual(panel!.warnings, [])
})

test('Packages tab without a notebook still shows the default env sections', async () => {
  const seen: unknown[] = []
  panel = await mount(panelModule, {
    host: envHost({
      'packages.installed': (input: unknown) => {
        seen.push(input)
        return { packages: PKGS }
      }
    })
  })
  await panel.select({ type: 'Tabs' }, 'packages')
  assert.ok(panel.find({ type: 'Text', text: /Select a notebook in the Notebooks tab/ }))
  assert.deepEqual(seen, [{ envId: 'default' }])
  assert.deepEqual(panel.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
})

test('Packages tab: choosing another env lists its packages', async () => {
  const seen: unknown[] = []
  await openEnvSections({
    'packages.installed': (input: { envId: string }) => {
      seen.push(input)
      return { packages: input.envId === 'default' ? [{ name: 'polars', version: '1.0' }] : PKGS }
    }
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  assert.deepEqual(seen, [{ envId: 'existing:cd' }, { envId: 'default' }])
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['polars'])
})

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test('Packages tab: while the notebook scan decides the env, the Installed table shows its loading state', async () => {
  let during: unknown = 'not sampled'
  await openEnvSections({
    'packages.missing': async () => {
      await sleep(30)
      during = panel?.find({ type: 'Table', label: INSTALLED })?.props.loading
      return { envId: 'existing:cd', mode: 'env', missing: [] }
    }
  })
  assert.equal(during, true)
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
  assert.equal(panel!.find({ type: 'Table', label: INSTALLED })?.props.loading, false)
})

test('Packages tab: with a manually chosen env the installed list does not wait for the notebook scan', async () => {
  let scanDone = false
  let scanning = false
  const installedWhileScanning: boolean[] = []
  await openEnvSections({
    'packages.missing': async () => {
      scanning = true
      await sleep(30)
      scanDone = true
      return { envId: 'existing:cd', mode: 'env', missing: [] }
    },
    'packages.installed': () => {
      if (scanning) installedWhileScanning.push(!scanDone)
      return { packages: PKGS }
    }
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  scanDone = false
  scanning = false
  installedWhileScanning.length = 0
  await panel!.select({ type: 'Tabs' }, 'running')
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.deepEqual(installedWhileScanning, [true], 'the list was requested while the scan was still running')
})

test('Packages tab without a notebook lists the installed packages without a scan', async () => {
  const seen: unknown[] = []
  panel = await mount(panelModule, {
    host: envHost({
      'packages.missing': () => {
        throw new Error('no scan without a notebook')
      },
      'packages.installed': (input: unknown) => {
        seen.push(input)
        return { packages: PKGS }
      }
    })
  })
  await panel.select({ type: 'Tabs' }, 'packages')
  assert.deepEqual(seen, [{ envId: 'default' }])
  assert.equal(panel.find({ type: 'Table', label: INSTALLED })?.props.loading, false)
})

test('Packages tab: a manual env choice is dropped when another notebook is picked', async () => {
  const seen: unknown[] = []
  await openEnvSections({
    'packages.missing': (input: { notebook: string }) => ({
      envId: input.notebook === A ? 'existing:cd' : 'existing:ab',
      mode: 'env',
      missing: []
    }),
    'packages.installed': (input: unknown) => {
      seen.push(input)
      return { packages: PKGS }
    }
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'default')
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  await panel!.selectRows({ label: TABLE }, ['/Users/me/proj/sub/b.py'])
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'existing:ab')
  assert.deepEqual(seen.at(-1), { envId: 'existing:ab' })
})

test('Packages tab: a manual env choice survives coming back to the same notebook', async () => {
  await openEnvSections()
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  await panel!.select({ type: 'Tabs' }, 'running')
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'default')
})

test('Packages tab: a failing list shows its message and no rows', async () => {
  await openEnvSections({
    'packages.installed': () => {
      throw hostError('env_missing', 'Env "default" has no Python yet. Create it in the Envs tab.')
    }
  })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('has no Python yet')))
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), [])
})

test('Packages tab: Uninstall needs a picked row, plans it, and nothing runs before Confirm', async () => {
  const planned: unknown[] = []
  const ran: unknown[] = []
  await openEnvSections({
    'packages.planUninstall': (input: unknown) => {
      planned.push(input)
      return UNINSTALL_PLAN
    },
    'plan.run': (input: unknown) => {
      ran.push(input)
      return { terminalId: 't1' }
    }
  })
  assert.equal(isDisabled('uninstall'), true)
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  assert.equal(isDisabled('uninstall'), false)
  await panel!.press({ testId: 'uninstall' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', name: 'pandas' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Uninstall pandas from open')
  assert.deepEqual(ran, [])
  await panel!.press({ text: 'Confirm' })
  assert.deepEqual(ran, [{ id: 'u1' }])
})

test('Packages tab: a locked env disables Uninstall, Install and Install from file but not Preview or Health', async () => {
  await openEnvSections({ 'packages.preview': () => ({ changes: [{ name: 'polars', from: null, to: '1.2.0' }] }) }, {
    envId: 'existing:ab',
    mode: 'env',
    missing: []
  })
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  await panel!.toggle({ type: 'Collapsible', label: 'Install from file' })
  await panel!.toggle({ type: 'Collapsible', label: 'Health' })
  await panel!.type({ label: 'Package name' }, 'polars')
  await panel!.type({ label: 'Requirements file' }, '/w/requirements.txt')
  assert.equal(isDisabled('uninstall'), true)
  assert.equal(isDisabled('file-install'), true)
  assert.equal(isDisabled('add-preview'), false)
  assert.equal(isDisabled('health-check'), false)
  await panel!.press({ testId: 'add-preview' })
  assert.ok(panel!.find({ testId: 'change-polars' }))
  assert.equal(isDisabled('add-install'), true, 'a locked env cannot install, previewed or not')
})

test('Packages tab: Add by name previews first, then Install plans the spec and shows the plan', async () => {
  const previewed: unknown[] = []
  const planned: unknown[] = []
  await openEnvSections({
    'packages.preview': (input: unknown) => {
      previewed.push(input)
      return {
        changes: [
          { name: 'marimo', from: '0.25.2', to: '0.26.0' },
          { name: 'polars', from: null, to: '1.2.0' }
        ]
      }
    },
    'packages.planInstall': (input: unknown) => {
      planned.push(input)
      return INSTALL_PLAN
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  assert.equal(isDisabled('add-preview'), true, 'nothing typed yet')
  assert.equal(isDisabled('add-install'), true, 'no preview yet')
  await panel!.type({ label: 'Package name' }, ' polars>=1 ')
  await panel!.press({ testId: 'add-preview' })
  assert.deepEqual(previewed, [{ envId: 'existing:cd', spec: 'polars>=1' }])
  assert.ok(panel!.find({ testId: 'change-polars', text: /\+.*polars.*1\.2\.0/ }))
  assert.ok(panel!.find({ testId: 'change-marimo', text: /marimo.*0\.25\.2.*0\.26\.0/ }))
  assert.equal(panel!.find({ type: 'Card' }), null, 'a preview is not a plan')
  assert.equal(isDisabled('add-install'), false)
  await panel!.press({ testId: 'add-install' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', packages: ['polars>=1'] }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Install dlt into proj/.venv')
})

test('Packages tab: editing the name after a preview turns Install off again', async () => {
  await openEnvSections({ 'packages.preview': () => ({ changes: [{ name: 'polars', from: null, to: '1.2.0' }] }) })
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  await panel!.type({ label: 'Package name' }, 'polars')
  await panel!.press({ testId: 'add-preview' })
  assert.equal(isDisabled('add-install'), false)
  await panel!.type({ label: 'Package name' }, '-fork')
  assert.equal(isDisabled('add-install'), true)
  assert.equal(panel!.find({ testId: 'change-polars' }), null, 'the old preview is gone')
})

test('Packages tab: a preview with no changes says so and does not offer Install', async () => {
  await openEnvSections({ 'packages.preview': () => ({ changes: [] }) })
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  await panel!.type({ label: 'Package name' }, 'polars')
  await panel!.press({ testId: 'add-preview' })
  assert.ok(panel!.find({ type: 'Text', text: /No changes/ }))
  assert.equal(isDisabled('add-install'), true)
})

test('Packages tab: a failing preview shows its message in a danger callout', async () => {
  await openEnvSections({
    'packages.preview': () => {
      throw hostError('pip_failed', 'No solution found when resolving dependencies')
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  await panel!.type({ label: 'Package name' }, 'zzz')
  await panel!.press({ testId: 'add-preview' })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('No solution found')))
  assert.equal(isDisabled('add-install'), true)
})

test('Packages tab: Install from file plans the absolute path and shows the plan', async () => {
  const planned: unknown[] = []
  await openEnvSections({
    'packages.planFromFile': (input: unknown) => {
      planned.push(input)
      return { ...INSTALL_PLAN, id: 'f1', title: 'Install packages from requirements.txt into open' }
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Install from file' })
  assert.equal(isDisabled('file-install'), true, 'no path yet')
  await panel!.type({ label: 'Requirements file' }, ' /w/requirements.txt ')
  await panel!.press({ testId: 'file-install' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', file: '/w/requirements.txt' }])
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Install packages from requirements.txt into open')
})

test('Packages tab: a refused file plan shows its message and no plan', async () => {
  await openEnvSections({
    'packages.planFromFile': () => {
      throw hostError('invalid_path', 'The requirements file path must be absolute and cannot start with -')
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Install from file' })
  await panel!.type({ label: 'Requirements file' }, 'requirements.txt')
  await panel!.press({ testId: 'file-install' })
  assert.equal(panel!.find({ type: 'Card' }), null)
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('must be absolute')))
})

test('Packages tab: Health shows a success callout, or a danger one listing the problems', async () => {
  const results = [
    { ok: true, problems: [] as string[] },
    { ok: false, problems: ["The package `requests` requires `idna>=2.5,<4`, but it's not installed"] }
  ]
  const seen: unknown[] = []
  await openEnvSections({
    'packages.health': (input: unknown) => {
      seen.push(input)
      return results.shift()
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Health' })
  assert.equal(panel!.find({ testId: 'health-result' }), null, 'nothing is checked until asked')
  await panel!.press({ testId: 'health-check' })
  assert.deepEqual(seen, [{ envId: 'existing:cd' }])
  assert.equal(panel!.find({ type: 'Callout', testId: 'health-result' })?.props.tone, 'success')
  await panel!.press({ testId: 'health-check' })
  const bad = panel!.find({ type: 'Callout', testId: 'health-result' })
  assert.equal(bad?.props.tone, 'danger')
  assert.ok(bad?.text.includes('requires `idna>=2.5,<4`'))
})

test('Packages tab: a failing health check shows its message in a danger callout', async () => {
  await openEnvSections({
    'packages.health': () => {
      throw hostError('pip_failed', 'error: cannot read env')
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Health' })
  await panel!.press({ testId: 'health-check' })
  assert.equal(panel!.find({ type: 'Callout', testId: 'health-result' })?.props.tone, 'danger')
  assert.ok(panel!.find({ testId: 'health-result' })?.text.includes('cannot read env'))
})

// --- one plan request at a time ---

/** A plan request that stays unanswered until `answer` is called. */
const heldRequest = () => {
  let answer: (plan: CommandPlan) => void = () => {}
  const done = requestPlan(() => new Promise<CommandPlan>((resolve) => (answer = resolve)))
  return { done, answer: (plan: CommandPlan) => answer(plan) }
}
const preparingShown = () => panel!.find({ type: 'Spinner', label: 'Preparing a plan' }) !== null

test('while a plan is being prepared, every plan button on every tab is off and the panel says so', async () => {
  await openPackages({
    'packages.installed': () => ({ packages: PKGS }),
    'updates.list': () => ({
      outdated: [{ name: 'marimo', version: '0.25.2', latest: '0.26.0', heldBackBy: null }],
      marimo: { installed: '0.25.2', latest: '0.26.0' },
      olderNotebooks: [],
      snapshot: { at: 1 }
    })
  })
  for (const label of ['Add by name', 'Install from file', 'Health']) await panel!.toggle({ type: 'Collapsible', label })
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  await panel!.type({ label: 'Pin to version' }, '1.0')
  await panel!.type({ label: 'Requirements file' }, '/w/requirements.txt')

  /** Each button must be on, off while a request is held, and on again after its answer. */
  const check = async (buttons: { testId?: string; type?: 'Button'; text?: string }[]) => {
    const off = () =>
      buttons.map((b) => {
        const found = panel!.find(b)
        assert.ok(found, JSON.stringify(b))
        return found.props.disabled === true
      })
    assert.deepEqual(off(), buttons.map(() => false))
    assert.equal(preparingShown(), false)
    const held = heldRequest()
    await panel!.rerender()
    assert.deepEqual(off(), buttons.map(() => true))
    assert.equal(preparingShown(), true)
    held.answer(UNINSTALL_PLAN)
    await held.done
    await panel!.rerender()
    assert.deepEqual(off(), buttons.map(() => false))
    assert.equal(preparingShown(), false)
  }

  await check(['install-dlt', 'uninstall', 'pin', 'update-marimo', 'update-all', 'undo', 'file-install'].map((testId) => ({ testId })))
  await panel!.select({ type: 'Tabs' }, 'environment')
  await panel!.toggle({ type: 'Collapsible', label: 'Create env' })
  await check([{ testId: 'remove-default' }, { type: 'Button', text: 'Plan create' }])
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  await panel!.select({ label: 'Source' }, 'library')
  await check([{ type: 'Button', text: 'Add library to Orca' }, { type: 'Button', text: 'Version with git' }])
})

test('a plan answered after a newer request is not shown, and is cancelled', async () => {
  const cancelled: unknown[] = []
  await openEnvSections({ 'plan.cancel': (input: unknown) => (cancelled.push(input), {}) })
  const slow = heldRequest()
  await requestPlan(async () => UNINSTALL_PLAN)
  slow.answer(INSTALL_PLAN)
  await slow.done
  await panel!.settled()
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Uninstall pandas from open')
  assert.deepEqual(cancelled, [{ id: 'i1' }])
})

test('Confirm does not clear a newer plan that arrived while it ran', async () => {
  await openEnvSections({
    'packages.planUninstall': () => UNINSTALL_PLAN,
    'plan.run': async () => {
      await requestPlan(async () => INSTALL_PLAN)
      return { terminalId: 't1' }
    }
  })
  await panel!.selectRows({ label: INSTALLED }, ['pandas'])
  await panel!.press({ testId: 'uninstall' })
  await panel!.press({ text: 'Confirm' })
  assert.equal(panel!.find({ type: 'Card' })?.label, 'Install dlt into proj/.venv')
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.text === 'Uninstall pandas from open: Running in terminal'))
})

// --- the env the sections act on ---

test('Packages tab: Rescan lists the env the scan now resolves, in Installed and Updates', async () => {
  let fail = true
  const updates: unknown[] = []
  await openEnvSections({
    'packages.missing': () => {
      if (fail) throw hostError('scan_failed', 'SyntaxError: bad')
      return { envId: 'existing:cd', mode: 'env', missing: [] }
    },
    'packages.installed': (input: { envId: string }) => ({ packages: input.envId === 'existing:cd' ? PKGS : [] }),
    'updates.list': (input: unknown) => (updates.push(input), NO_UPDATES)
  })
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), [])
  fail = false
  await panel!.press({ label: 'Rescan' })
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'existing:cd')
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
  assert.deepEqual(updates.at(-1), { envId: 'existing:cd' })
  assert.equal(panel!.find({ type: 'Spinner', label: 'Checking PyPI' }), null)
})

test('Packages tab: during the first scan nothing acts on the default env', async () => {
  const asked: unknown[] = []
  let during: unknown[] = []
  await openEnvSections({
    'packages.missing': async () => {
      await sleep(30)
      during = [
        panel!.find({ label: 'Check for updates' })?.props.disabled,
        panel!.find({ label: 'Refresh installed' })?.props.disabled,
        asked.length
      ]
      return { envId: 'existing:cd', mode: 'env', missing: [] }
    },
    'packages.installed': (input: unknown) => (asked.push(input), { packages: PKGS }),
    'extras.list': (input: unknown) => (asked.push(input), { dist: 'marimo', error: 'not_installed' })
  })
  assert.deepEqual(during, [true, true, 0])
  assert.equal(panel!.find({ label: 'Refresh installed' })?.props.disabled, false)
})

test('Packages tab: Preview, Install and Install from file are off while a scan is running', async () => {
  let during: boolean[] | null = null
  let sample = false
  await openEnvSections({
    'packages.missing': async () => {
      if (sample) {
        await sleep(30)
        during = ['add-preview', 'add-install', 'file-install'].map(isDisabled)
      }
      return { envId: 'existing:cd', mode: 'env', missing: [] }
    },
    'packages.preview': () => ({ changes: [{ name: 'polars', from: null, to: '1.2.0' }] })
  })
  for (const label of ['Add by name', 'Install from file', 'Health']) await panel!.toggle({ type: 'Collapsible', label })
  await panel!.type({ label: 'Package name' }, 'polars')
  await panel!.press({ testId: 'add-preview' })
  await panel!.type({ label: 'Requirements file' }, '/w/requirements.txt')
  sample = true
  await panel!.press({ label: 'Rescan' })
  assert.deepEqual(during, [true, true, true])
  assert.deepEqual(['add-preview', 'add-install', 'file-install'].map(isDisabled), [false, false, false])
})

test('Packages tab: after a failed scan the default env sections work', async () => {
  await openEnvSections({
    'packages.missing': () => {
      throw hostError('scan_failed', 'SyntaxError: bad')
    }
  })
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'default')
  assert.deepEqual(panel!.rowsOf({ label: INSTALLED }), ['marimo', 'pandas'])
  assert.equal(panel!.find({ label: 'Refresh installed' })?.props.disabled, false)
})

// --- the pin box belongs to the picked package ---

const pinValue = () => panel!.find({ type: 'Input', label: 'Pin to version' })?.props.value
const typePin = async (name: string) => {
  await panel!.selectRows({ label: INSTALLED }, [name])
  await panel!.type({ label: 'Pin to version' }, '2.3.1', { replace: true })
  assert.equal(pinValue(), '2.3.1')
}

test('Packages tab: the pin box empties when another row is picked or the pick leaves the list', async () => {
  let packages = PKGS
  await openEnvSections({ 'packages.installed': () => ({ packages }) })
  await typePin('pandas')
  await panel!.selectRows({ label: INSTALLED }, ['marimo'])
  assert.equal(pinValue(), '')
  assert.equal(isDisabled('pin'), true)
  await typePin('pandas')
  packages = [PKGS[0]!]
  await panel!.press({ label: 'Refresh installed' })
  assert.equal(pinValue(), '')
})

test('Packages tab: the pin box empties when another env or another notebook is chosen', async () => {
  await openEnvSections()
  await typePin('pandas')
  await panel!.select({ type: 'Select', label: 'Env' }, 'default')
  assert.equal(pinValue(), '')
  await typePin('pandas')
  await panel!.select({ type: 'Tabs' }, 'notebooks')
  await panel!.selectRows({ label: TABLE }, ['/Users/me/proj/sub/b.py'])
  await panel!.select({ type: 'Tabs' }, 'packages')
  assert.equal(pinValue(), '')
})

// --- a chosen env that no longer exists ---

test('Packages tab: a chosen env that was forgotten is dropped for the notebook env', async () => {
  let envs = ENVS
  const seen: unknown[] = []
  await openEnvSections({
    'envs.list': () => ({ envs, projectEnv: 'existing:cd' }),
    'envs.forget': () => {
      envs = ENVS.filter((e) => e.id !== 'existing:ab')
      return { ok: true }
    },
    'packages.installed': (input: unknown) => (seen.push(input), { packages: PKGS })
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'existing:ab')
  await panel!.select({ type: 'Tabs' }, 'environment')
  await panel!.press({ testId: 'forget-existing:ab' })
  await panel!.press({ testId: 'forget-confirm' })
  await panel!.select({ type: 'Tabs' }, 'packages')
  const select = panel!.find({ type: 'Select', label: 'Env' })
  assert.equal(select?.props.value, 'existing:cd')
  assert.ok(!(select?.props.options as { value: string }[]).some((o) => o.value === 'existing:ab'))
  assert.deepEqual(seen.at(-1), { envId: 'existing:cd' })
})

test('Packages tab: confirming the removal of the chosen env while on the tab drops the choice', async () => {
  const data = { id: 'data', name: 'data', path: '/h/envs/data', kind: 'plugin', allowChanges: false, marimoVersion: null }
  let envs = [...ENVS, data]
  let ran = false
  await openEnvSections({
    'envs.list': () => ({ envs, projectEnv: null }),
    'envs.planRemove': () => ({ ...INSTALL_PLAN, id: 'r1', title: 'Remove env data', kind: 'remove-env' }),
    'plan.run': () => {
      ran = true
      return { terminalId: 't1' }
    },
    'plan.wait': () => {
      if (!ran) return { runs: [] }
      envs = ENVS // rm has finished: the worker forgot the env
      return { runs: [{ id: 'r1', title: 'Remove env data', kind: 'remove-env', state: 'ok', message: null }] }
    }
  })
  await panel!.select({ type: 'Select', label: 'Env' }, 'data')
  await panel!.select({ type: 'Tabs' }, 'environment')
  await panel!.press({ testId: 'remove-data' })
  await panel!.select({ type: 'Tabs' }, 'packages')
  await panel!.press({ text: 'Confirm' })
  assert.equal(panel!.find({ type: 'Select', label: 'Env' })?.props.value, 'existing:cd')
})

// --- Install all, and what happens when a command ends ---

const miss = (module: string, extra: Record<string, unknown> = {}) => ({
  module,
  guess: module,
  pypi: `https://pypi.org/project/${module}/`,
  optional: false,
  locations: [{ file: A, line: 1 }],
  ...extra
})

test('Install all plans every required name once, edited names included, in one plan', async () => {
  const planned: unknown[] = []
  await openPackages(
    { 'packages.planInstall': (input: unknown) => (planned.push(input), INSTALL_PLAN) },
    { envId: 'existing:cd', mode: 'env', missing: [DLT, miss('polars'), miss('polars_x', { guess: 'polars' }), miss('ns', { guess: '' }), CV2] }
  )
  await panel!.type({ label: 'Package for dlt' }, 'dlt[duckdb]', { replace: true })
  await panel!.press({ text: 'Install all (2)' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', packages: ['dlt[duckdb]', 'polars'] }])
  assert.ok(panel!.find({ type: 'Card' }), 'the plan is shown, nothing ran')
  assert.deepEqual(panel!.warnings, [])
})

test('Install all of a sandbox notebook edits its inline dependencies', async () => {
  const planned: unknown[] = []
  await openPackages(
    { 'packages.planInlineDep': (input: unknown) => (planned.push(input), { ...INSTALL_PLAN, kind: 'inline-dep' }) },
    { envId: 'default', mode: 'sandbox', missing: [DLT, miss('polars')] }
  )
  await panel!.press({ testId: 'install-all' })
  assert.deepEqual(planned, [{ notebook: A, packages: ['dlt', 'polars'] }])
})

test('Install all is not offered for one required import, and is off for a locked env', async () => {
  await openPackages()
  assert.equal(panel!.find({ testId: 'install-all' }), null)
  await panel!.unmount()
  await openPackages({}, { envId: 'existing:ab', mode: 'env', missing: [DLT, miss('polars')] } as never)
  assert.equal(panel!.find({ testId: 'install-all' })?.props.disabled, true)
})

test('when an install ends the panel says so and scans again without a press', async () => {
  let missing: unknown[] = [DLT]
  const dismissed: unknown[] = []
  const answers = [
    [{ id: 'i1', title: 'Install dlt', kind: 'install', state: 'running', message: null }],
    [{ id: 'i1', title: 'Install dlt', kind: 'install', state: 'ok', message: null }]
  ]
  let started = false
  await openPackages({
    'packages.missing': () => ({ envId: 'existing:cd', mode: 'env', missing }),
    'packages.planInstall': () => INSTALL_PLAN,
    'plan.run': () => {
      started = true
      return { terminalId: 't1' }
    },
    'plan.wait': () => {
      if (!started) return { runs: [] }
      if (answers.length === 1) missing = []
      return { runs: answers.length > 1 ? answers.shift() : answers[0] }
    },
    'plan.dismiss': (input: unknown) => (dismissed.push(input), { ok: true })
  })
  await panel!.press({ testId: 'install-dlt' })
  await panel!.press({ text: 'Confirm' })
  await panel!.settled()
  assert.ok(panel!.find({ type: 'Text', text: /Nothing is missing/ }), 'the list refreshed by itself')
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.text.includes('Install dlt: done') && c.props.tone === 'success'))
  assert.ok(!panel!.summary().some((l) => l.includes('Running in terminal')))
  await panel!.press({ text: 'Dismiss' })
  assert.deepEqual(dismissed, [{ id: 'i1' }])
  assert.equal(panel!.find({ text: 'Dismiss' }), null)
  assert.deepEqual(panel!.refusals, [])
})

test('a failed command found when the panel opens is shown as failed', async () => {
  await openPackages({
    'plan.wait': () => ({
      runs: [{ id: 'x', title: 'Install dlt', kind: 'install', state: 'failed', message: 'step 1 of 1 failed. Its terminal says why.' }]
    })
  })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'danger' && c.text.includes('step 1 of 1 failed')))
})

test('Packages tab: a package published only as source says why it has no preview, and Install stays possible', async () => {
  const planned: unknown[] = []
  await openEnvSections({
    'packages.preview': () => ({ changes: [], needsBuild: true }),
    'packages.planInstall': (input: unknown) => {
      planned.push(input)
      return INSTALL_PLAN
    }
  })
  await panel!.toggle({ type: 'Collapsible', label: 'Add by name' })
  await panel!.type({ label: 'Package name' }, 'only')
  await panel!.press({ testId: 'add-preview' })
  assert.ok(panel!.findAll({ type: 'Callout' }).some((c) => c.props.tone === 'warning' && c.text.includes('only as source')))
  assert.equal(panel!.find({ type: 'Text', text: /No changes/ }), null)
  assert.equal(isDisabled('add-install'), false)
  await panel!.press({ testId: 'add-install' })
  assert.deepEqual(planned, [{ envId: 'existing:cd', packages: ['only'] }])
})
