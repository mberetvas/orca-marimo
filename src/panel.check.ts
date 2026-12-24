// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Requests are stubbed here so each scenario shows a distinct state.
import { defineCheck, hostError } from 'orca/testing'
import type { CheckRow, NotebookInfo, RuntimeRow } from './protocol'

const notebook = (path: string, extra: Partial<NotebookInfo> = {}): NotebookInfo => ({
  path,
  workspaceId: 'w1',
  workspaceName: 'main',
  projectName: 'demo',
  source: 'project',
  generatedWith: '0.25.2',
  hasInlineDeps: false,
  ...extra
})

const runtime = (port: number, extra: Partial<RuntimeRow> = {}): RuntimeRow => ({
  port,
  pid: 4000 + port,
  notebook: `/Users/me/projects/demo/nb${port}.py`,
  owned: true,
  url: `http://localhost:${port}/`,
  terminalId: `t${port}`,
  startedAt: 1,
  state: 'running',
  ...extra
})

const OK_ROWS: CheckRow[] = [
  { id: 'uv', label: 'uv', state: 'ok', detail: '0.11.23' },
  { id: 'marimo', label: 'marimo', state: 'ok', detail: '0.25.2' }
]

const ENV_REQUESTS = {
  'envs.list': {
    envs: [
      { id: 'default', name: 'default', path: '/h/.orca-marimo/envs/default', kind: 'plugin' as const, allowChanges: false, marimoVersion: '0.25.2', stored: true, removable: true },
      { id: 'existing:ab', name: 'proj/.venv', path: '/p/.venv', kind: 'existing' as const, allowChanges: false, marimoVersion: null, stored: true, removable: false }
    ],
    projectEnv: null
  },
  'workspace.current': { workspaceId: 'w1', projectId: 'p1' }
}

export default defineCheck({
  empty: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS }
    }
  },
  twoNotebooks: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': {
        notebooks: [
          notebook('/Users/me/projects/demo/analysis.py'),
          notebook('/Users/me/Orca Marimo/notebooks/scratch.py', {
            source: 'library',
            workspaceId: null,
            workspaceName: null,
            projectName: null,
            generatedWith: null,
            hasInlineDeps: true
          })
        ],
        truncated: false
      },
      'status.get': { rows: OK_ROWS }
    }
  },
  // Same notebook name in two repos: the sections tell them apart at sidebar width.
  sameNameTwoRepos: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': {
        notebooks: [
          notebook('/Users/me/projects/shop/report.py', { projectName: 'shop', workspaceName: 'main' }),
          notebook('/Users/me/projects/shop/sub/report.py', { projectName: 'shop', workspaceName: 'main' }),
          notebook('/Users/me/projects/blog/report.py', {
            workspaceId: 'w2',
            projectName: 'blog',
            workspaceName: 'main'
          })
        ],
        truncated: false
      },
      'status.get': { rows: OK_ROWS }
    }
  },
  // The default source is This project; with nothing focused the empty table says so.
  noFocusedProject: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false, reason: 'no_focused_project' as const },
      'status.get': { rows: OK_ROWS }
    }
  },
  noWorkspace: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': () => {
        throw hostError('no_workspace', 'No workspace is open')
      },
      'status.get': { rows: OK_ROWS }
    }
  },
  // Before the default env is created it is listed as virtual: no Remove button; an existing env offers Forget.
  // A plugin env whose folder is missing or outside the env folder: Forget (with the reason) instead of Remove.
  strandedEnv: {
    requests: {
      ...ENV_REQUESTS,
      'envs.list': {
        envs: ENV_REQUESTS['envs.list'].envs.map((e) => (e.id === 'default' ? { ...e, removable: false } : e)),
        projectEnv: null
      },
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS }
    }
  },
  virtualDefaultEnv: {
    requests: {
      ...ENV_REQUESTS,
      'envs.list': {
        envs: ENV_REQUESTS['envs.list'].envs.map((e) => (e.id === 'default' ? { ...e, marimoVersion: null, stored: false, removable: false } : e)),
        projectEnv: null
      },
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS }
    }
  },
  // The focused workspace has its own .venv that nothing uses yet: offered on the Notebooks and Envs tabs.
  venvOffered: {
    requests: {
      ...ENV_REQUESTS,
      'envs.list': { ...ENV_REQUESTS['envs.list'], workspaceEnv: null, suggestion: { workspaceId: 'w1', path: '/Users/me/projects/demo/.venv', hasMarimo: true } },
      'notebooks.list': { notebooks: [notebook('/Users/me/projects/demo/analysis.py')], truncated: false },
      'status.get': { rows: OK_ROWS }
    }
  },
  // One command that failed, one that left conflicts.
  planResults: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS },
      'plan.wait': {
        runs: [
          { id: 'a', title: 'Install dlt into default', kind: 'install' as const, state: 'failed' as const, message: 'step 1 of 1 failed. Its terminal says why.' },
          { id: 'b', title: 'Update marimo in default', kind: 'upgrade' as const, state: 'conflicts' as const, message: 'done, but uv pip check found packages that do not fit together. Its terminal lists them.' }
        ]
      }
    }
  },
  // The checklist is a section of the Envs tab: a project env is picked, and rows in each state with a fix.
  statusInEnvs: {
    requests: {
      ...ENV_REQUESTS,
      'envs.list': { ...ENV_REQUESTS['envs.list'], projectEnv: 'existing:ab' },
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': {
        rows: [
          { id: 'uv', label: 'uv', state: 'ok', detail: '0.11.23' },
          { id: 'marimo-cli', label: 'marimo CLI', state: 'missing', detail: 'Not found', fix: 'Create the default env in the Envs tab' },
          { id: 'orca-cli', label: 'Orca CLI', state: 'warn', detail: 'Not found', fix: 'Orca CLI not found; tabs open through a terminal instead' }
        ]
      }
    }
  },
  uvMissing: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': {
        rows: [
          {
            id: 'uv',
            label: 'uv',
            state: 'missing',
            detail: 'not found on PATH',
            fix: 'curl -LsSf https://astral.sh/uv/install.sh | sh'
          },
          { id: 'orca', label: 'Orca CLI', state: 'warn', detail: 'not found' }
        ]
      }
    }
  },
  // An owned and a foreign server. The tree holds every tab, so the Running tab is checked here too.
  running: {
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS },
      'runtimes.list': {
        rows: [
          runtime(2718, { notebook: '/Users/me/projects/demo/analysis.py' }),
          runtime(2719, { owned: false, url: null, terminalId: null, startedAt: null, notebook: '/Users/me/other/report.py' })
        ]
      }
    }
  },
  // "Open in: System browser" is stored; the select shows it on the Notebooks tab and the Running tab.
  openInSystem: {
    storage: { openIn: 'system' },
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [notebook('/Users/me/projects/demo/analysis.py')], truncated: false },
      'status.get': { rows: OK_ROWS },
      'runtimes.list': { rows: [runtime(2718, { notebook: '/Users/me/projects/demo/analysis.py' })] }
    }
  },
  // The Packages tab for a picked notebook: a plain miss, an optional one, and the unlocked default env.
  missingPackages: {
    persisted: { plugin: { 'notebooks.selected': '/Users/me/projects/demo/analysis.py' } },
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS },
      'packages.missing': {
        envId: 'default',
        mode: 'env',
        missing: [
          {
            module: 'dlt',
            guess: 'dlt',
            pypi: 'https://pypi.org/project/dlt/',
            optional: false,
            locations: [
              { file: '/Users/me/projects/demo/analysis.py', line: 10 },
              { file: '/Users/me/projects/demo/analysis.py', line: 20 }
            ]
          },
          {
            module: 'cv2',
            guess: 'opencv-python',
            pypi: 'https://pypi.org/project/opencv-python/',
            optional: true,
            locations: [{ file: '/Users/me/projects/demo/analysis.py', line: 3 }]
          }
        ]
      }
    }
  },
  // The same notebook in a locked project env: Install is off and the row says why.
  missingPackagesLocked: {
    persisted: { plugin: { 'notebooks.selected': '/Users/me/projects/demo/analysis.py' } },
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS },
      'packages.missing': {
        envId: 'existing:ab',
        mode: 'env',
        missing: [
          {
            module: 'dlt',
            guess: 'dlt',
            pypi: 'https://pypi.org/project/dlt/',
            optional: false,
            locations: [{ file: '/Users/me/projects/demo/analysis.py', line: 10 }]
          }
        ]
      }
    }
  },
  // Outdated packages in the default env: marimo pinned at the top with its badge, an Update cell per
  // outdated row, Update all, and Undo last update because an upgrade left a snapshot.
  outdatedPackages: {
    persisted: { plugin: { 'notebooks.selected': '/Users/me/projects/demo/analysis.py' } },
    requests: {
      ...ENV_REQUESTS,
      'notebooks.list': { notebooks: [], truncated: false },
      'status.get': { rows: OK_ROWS },
      'packages.missing': { envId: 'default', mode: 'env', missing: [] },
      'packages.installed': {
        packages: [
          { name: 'marimo', version: '0.25.2' },
          { name: 'pandas', version: '2.3.1' },
          { name: 'polars', version: '1.2.0' }
        ]
      },
      'updates.list': {
        outdated: [
          { name: 'marimo', version: '0.25.2', latest: '0.26.0', heldBackBy: null },
          { name: 'pandas', version: '2.3.1', latest: '3.0.0', heldBackBy: 'marimo (<3)' }
        ],
        marimo: { installed: '0.25.2', latest: '0.26.0' },
        olderNotebooks: ['/Users/me/projects/demo/old.py', '/Users/me/projects/demo/sub/older.py'],
        snapshot: { at: 1764700000000 }
      }
    }
  }
})
