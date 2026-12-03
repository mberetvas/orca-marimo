import { mockHost, mount, type TestPanel } from 'orca/testing'
import type { CheckRow, CommandPlan, EnvRecord, NotebookInfo } from '../protocol'
import * as panelModule from '../panel'

export const nb = (path: string, extra: Partial<NotebookInfo> = {}): NotebookInfo => ({
  path,
  workspaceId: 'w1',
  workspaceName: 'main',
  projectName: 'proj',
  source: 'project',
  generatedWith: '0.25.2',
  hasInlineDeps: false,
  ...extra
})

export const NOTEBOOKS = [
  nb('/Users/me/proj/a.py'),
  nb('/Users/me/proj/sub/b.py', { generatedWith: null, hasInlineDeps: true })
]

export const ROWS: CheckRow[] = [
  {
    id: 'uv',
    label: 'uv',
    state: 'missing',
    detail: 'not found',
    fix: 'curl -LsSf https://astral.sh/uv/install.sh | sh'
  },
  { id: 'marimo', label: 'marimo', state: 'ok', detail: '0.25.2' },
  { id: 'orca', label: 'Orca CLI', state: 'warn', detail: 'not found' }
]

export const LIB = '/Users/me/Orca Marimo/notebooks'
export const LIB_STATUS = { path: LIB, registered: false, git: false }
export const WORKSPACES = [
  { id: 'w1', name: 'main', project: 'proj', path: '/Users/me/proj' },
  { id: 'w2', name: 'feat', project: 'other', path: '/Users/me/other' }
]
export const NO_UPDATES = {
  outdated: [] as never[],
  marimo: { installed: '', latest: null },
  olderNotebooks: [],
  snapshot: null
}

export const hostWith = (over: Record<string, unknown> = {}, storage?: Record<string, unknown>) =>
  mockHost({
    ...(storage ? { storage: storage as never } : {}),
    requests: {
      'notebooks.list': () => ({ notebooks: NOTEBOOKS, truncated: false }),
      'status.get': () => ({ rows: ROWS }),
      'envs.list': () => ({ envs: [], projectEnv: null }),
      'workspace.current': () => ({ workspaceId: null, projectId: null }),
      'packages.installed': () => ({ packages: [] }),
      'updates.list': () => NO_UPDATES,
      'extras.list': () => ({ dist: 'marimo', error: 'not_installed' }),
      'library.status': () => LIB_STATUS,
      'workspaces.list': () => ({ workspaces: WORKSPACES }),
      ...over
    }
  })

export const TABLE = 'Notebooks: proj / main'

/** The `timeoutMs` the panel passed with its first request of this name. */
export const timeoutOf = (p: TestPanel, name: string) =>
  (p.host.callsOf('plugin.request') as { name: string; timeoutMs?: number }[]).find((c) => c.name === name)?.timeoutMs

export type EnvRow = EnvRecord & { marimoVersion: string | null; removable?: boolean }

export const ENVS: EnvRow[] = [
  { id: 'default', name: 'default', path: '/h/envs/default', kind: 'plugin', allowChanges: false, marimoVersion: '0.25.2' },
  { id: 'existing:ab', name: 'proj/.venv', path: '/p/.venv', kind: 'existing', allowChanges: false, marimoVersion: null },
  { id: 'existing:cd', name: 'open', path: '/o/.venv', kind: 'existing', allowChanges: true, marimoVersion: '0.24.0' }
]

export const UV_OK: CheckRow[] = [{ id: 'uv', label: 'uv', state: 'ok', detail: '0.11.23' }]

export const envHost = (over: Record<string, unknown> = {}) =>
  hostWith({
    'status.get': () => ({ rows: UV_OK }),
    'envs.list': () => ({ envs: ENVS, projectEnv: 'existing:cd' }),
    'workspace.current': () => ({ workspaceId: 'w1', projectId: 'p1' }),
    ...over
  })

export const A = '/Users/me/proj/a.py'
export const OPENED = { url: 'http://localhost:2718?access_token=t', port: 2718, warning: null }
export const INSTALL_PLAN: CommandPlan = {
  id: 'i1',
  title: 'Install dlt into proj/.venv',
  commands: ["'uv' 'pip' 'install' '--no-config' '-p' '/p/.venv' 'dlt'"],
  warnings: ['Downloads the packages from PyPI'],
  envId: 'existing:ab',
  kind: 'install'
}
export const PKGS = [
  { name: 'marimo', version: '0.26.0' },
  { name: 'pandas', version: '2.3.1' }
]
export const INSTALLED = 'Installed packages'

/** Mounts the panel, selects `a.py`, and opens the Packages tab. */
export async function mountPackages(
  over: Record<string, unknown> = {},
  missing: unknown = { envId: 'existing:cd', mode: 'env', missing: [] }
): Promise<TestPanel> {
  const p = await mount(panelModule, {
    host: envHost({ 'packages.missing': () => missing, ...over })
  })
  await p.selectRows({ label: TABLE }, [A])
  await p.select({ type: 'Tabs' }, 'packages')
  return p
}

export const mountEnvSections = (
  over: Record<string, unknown> = {},
  missing: unknown = { envId: 'existing:cd', mode: 'env', missing: [] }
) => mountPackages({ 'packages.installed': () => ({ packages: PKGS }), ...over }, missing)
