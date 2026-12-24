// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Each task adds its requests to PluginRequests / PluginPanelEvents below.

/**
 * Orca's maximum panel request timeout. Requests whose handler can run long (start marimo 30 s + open
 * the tab up to 60 s, slow uv dry runs) use it, so the panel never reports a failure for work that then succeeds.
 */
export const LONG_REQUEST_MS = 120_000

export type EnvKind = 'plugin' | 'uv-tool' | 'existing'
export interface EnvRecord {
  id: string
  name: string
  path: string
  kind: EnvKind
  allowChanges: boolean
}
/** A workspace's own `.venv` that its notebooks do not use yet. */
export interface VenvSuggestion {
  workspaceId: string
  path: string
  /** False: it cannot run notebooks until marimo is installed in it. */
  hasMarimo: boolean
}
export interface NotebookInfo {
  path: string
  workspaceId: string | null
  /** Display name of the workspace (null for the library), for grouping in the panel. */
  workspaceName: string | null
  /** The workspace's project name, to tell same-named workspaces of two projects apart. */
  projectName: string | null
  source: 'project' | 'library'
  generatedWith: string | null
  hasInlineDeps: boolean
}
/** What the Notebooks tab lists: the focused workspace, every workspace, the library, or all of those. */
export type NotebookSource = 'this' | 'project' | 'library' | 'all'
/** Where a notebook is shown: an Orca browser tab, or the system's default browser. Stored under `openIn`. */
export type OpenIn = 'orca' | 'system'
/** The agents `marimo pair` can message; the values are Orca's agent ids. */
export type PairAgent = 'claude' | 'codex' | 'opencode' | 'antigravity'
export interface CheckRow {
  id: string
  label: string
  state: 'ok' | 'warn' | 'missing'
  detail: string
  fix?: string
}
export interface CommandPlan {
  id: string
  title: string
  commands: string[]
  warnings: string[]
  envId?: string
  /**
   * An `env-create` plan: the record the runner saves when it starts the terminal (a failed create can then be
   * retried or removed). A `remove-env` plan: the
   * record as it was planned; the runner refuses when the stored record no longer has its path.
   */
  record?: EnvRecord
  kind:
    | 'env-create'
    | 'remove-env'
    | 'install'
    | 'uninstall'
    | 'upgrade'
    | 'undo'
    | 'inline-dep'
    | 'repo-add'
    | 'git-init'
    | 'copy'
  /** An `undo` plan that goes back past the newest undo snapshot: its `at`, dropped when the plan runs. */
  undoDrops?: number
  /** A `copy` plan: the file to copy and where it goes; the runner copies it itself, no terminal. */
  copy?: { src: string; dest: string }
}
/** A confirmed plan whose terminal has opened. */
export interface PlanRun {
  id: string
  title: string
  kind: CommandPlan['kind']
  /**
   * `conflicts`: the change is made, but the closing `uv pip check` failed. `unknown`: nobody can say, because
   * the terminal closed (or the command was interrupted) first.
   */
  state: 'running' | 'ok' | 'conflicts' | 'failed' | 'unknown'
  message: string | null
}
export interface RuntimeRow {
  port: number
  pid: number
  notebook: string | null
  owned: boolean
  url: string | null
  terminalId: string | null
  startedAt: number | null
  state: 'running' | 'starting'
}
/** A marimo this plugin started in a terminal; stored under `runtimes` keyed by port. */
export interface StoredRuntime {
  port: number
  notebook: string
  terminalId: string
  workspaceId: string
  tokenFile: string
  /** The server's address without the access token: the token is only in `tokenFile`. */
  url: string
  startedAt: number
  /** The env whose marimo runs it. Absent on records saved before this was recorded: such a server blocks no env removal. */
  envId?: string
  /** How it was launched; absent on records saved before this was recorded. */
  mode?: 'sandbox' | 'env'
}
/** One import of a notebook that its env cannot import; `guess` is the editable package name, empty for a namespace package, whose `hint` says why. */
export interface MissingPackage {
  module: string
  guess: string
  hint?: string
  pypi: string
  optional: boolean
  locations: { file: string; line: number }[]
}
/** One package of an env, from `uv pip list`. */
export interface InstalledPackage {
  name: string
  version: string
}
/** One package with a newer release, from `uv pip list --outdated`. */
export interface OutdatedPackage {
  name: string
  version: string
  latest: string
}
/** An outdated package, and `marimo (<12)` when an installed package's requirements forbid the latest version. */
export interface OutdatedRow extends OutdatedPackage {
  heldBackBy: string | null
}
/** What an install would do to one package, from `uv pip install --dry-run`; `from` is null for a new one, `to` for a removed one. */
export interface PackageChange {
  name: string
  from: string | null
  to: string | null
}
/** `full`: every package of the extra is installed; `empty`: none is; else `partial`. */
export type ExtraState = 'full' | 'partial' | 'empty'
/** One optional extra of a package, with how many of its requirements are installed (approximate: markers are ignored). */
export interface ExtraInfo {
  name: string
  requires: string[]
  installed: number
  total: number
  state: ExtraState
}
export type PluginErrorCode =
  | 'env_locked'
  | 'env_missing'
  | 'no_workspace'
  | 'marimo_start_failed'
  | 'tab_failed'
  | 'exists'
  | 'invalid_name'
  | 'invalid_path'
  | 'not_owned'
  | 'plan_unknown'
  | 'scan_failed'
  | 'pip_failed'
  | 'needs_build'
  | 'no_snapshot'
  | 'orca_missing'
  | 'unsupported_platform'
  | 'open_failed'
  | 'env_in_use'
  | 'runtime_check_failed'
  | 'inline_deps_review'
  | 'pair_unavailable'

declare module 'orca' {
  // Each task adds its entries here: `'name': { input: {...}; output: {...} }`.
  interface PluginRequests {
    /**
     * Marimo notebooks of the focused workspace (`this`), of every local workspace (`project`), of the notebook
     * library folder (`library`), or of every workspace and the library (`all`). `this` with no focused workspace
     * gives no rows and `reason: 'no_focused_project'`.
     */
    'notebooks.list': {
      input: { source: NotebookSource }
      output: { notebooks: NotebookInfo[]; truncated: boolean; reason?: 'no_focused_project' }
    }
    /** The availability checklist for an env (the default env when `envId` is omitted). */
    'status.get': {
      input: { envId?: string }
      output: { rows: CheckRow[] }
    }
    /**
     * Every env, the default one included even before it exists; `projectEnv` is the project's choice.
     * `stored` is false only for the virtual default env (not created yet, so nothing to remove). `removable` is
     * true only for a stored plugin env whose folder passes the Remove location and venv-marker checks (not
     * whether a server uses it); false for existing envs and for plugin envs that are stranded (folder missing,
     * outside the env folder, a symlink, not a venv), which can only be forgotten. With `workspaceId`:
     * `workspaceEnv` is that workspace's own choice, which wins over `projectEnv`, and `suggestion` its `.venv`
     * when nothing uses it yet.
     */
    'envs.list': {
      input: { projectId?: string | null; workspaceId?: string | null }
      output: {
        envs: (EnvRecord & { marimoVersion: string | null; stored: boolean; removable: boolean })[]
        projectEnv: string | null
        workspaceEnv?: string | null
        suggestion?: VenvSuggestion | null
      }
    }
    /** The commands that would create `<envRoot>/<name>`; nothing runs until `plan.run`. */
    'envs.planCreate': {
      input: { name: string; python?: string; packages?: string[] }
      output: CommandPlan
    }
    /** Records a folder with `bin/marimo` as a locked env (`kind: 'existing'`). */
    'envs.addExisting': {
      input: { path: string }
      output: { env: EnvRecord }
    }
    /**
     * The plan `rm -rf -- <path>` for an env the plugin created (kind `remove-env`); nothing runs until `plan.run`,
     * which checks everything again and, once the folder is deleted, drops the record, the project choices of it and
     * its undo snapshot and undo files. Rejects `invalid_path` (the folder is not a plain, non-symlink venv strictly
     * inside the env folder setting, or the record moved), `not_owned` (an env the plugin did not create: forget it
     * instead), `env_missing`, `env_in_use` (a server this plugin started with it is running) and
     * `runtime_check_failed` (ps or lsof could not run).
     */
    'envs.planRemove': {
      input: { envId: string }
      output: CommandPlan
    }
    /**
     * Forgets an env the plugin does not manage: one it did not create, or a plugin env whose folder cannot be
     * removed (`removable` false in `envs.list`). Drops its record, the project choices of it, its undo snapshot
     * and undo files. Runs no command and never touches the env's folder. Rejects `not_owned` (a plugin env that
     * can be removed: remove it instead), `env_missing`, `env_in_use` and `runtime_check_failed`.
     */
    'envs.forget': {
      input: { envId: string }
      output: { ok: true }
    }
    /** Unlocks (or locks again) an env the plugin did not create. */
    'envs.setAllowChanges': {
      input: { id: string; allow: boolean }
      output: { env: EnvRecord }
    }
    /** Records the workspace's `.venv` as a locked env and picks it for that workspace alone. */
    'envs.useVenv': {
      input: { workspaceId: string }
      output: { env: EnvRecord }
    }
    /** The workspace follows its project's env again. */
    'envs.clearForWorkspace': {
      input: { workspaceId: string }
      output: { ok: true }
    }
    /** The env a project's notebooks run in; `envId: null` clears the choice. */
    'envs.chooseForProject': {
      input: { projectId: string; envId: string | null }
      output: { projectEnv: string | null }
    }
    /** Runs a stored plan in a visible terminal of the focused workspace. */
    'plan.run': {
      input: { id: string }
      /** `terminalId` is null for a `copy` plan, which runs without a terminal. */
      output: { terminalId: string | null }
    }
    /**
     * The plans run so far, with their results. Answers when one of them ends, or after about 90 s with it still
     * `running`; at once when none is running. Settled runs stay listed until `plan.dismiss`.
     */
    'plan.wait': {
      input: Record<string, never>
      output: { runs: PlanRun[] }
    }
    /** Drops a run from `plan.wait`. For one that never reported (interrupted), this is how to give up on it. */
    'plan.dismiss': {
      input: { id: string }
      output: { ok: true }
    }
    /** Forgets a stored plan. */
    'plan.cancel': {
      input: { id: string }
      output: { ok: true }
    }
    /** Starts marimo for a notebook in an Orca terminal and shows it as `openIn` (plugin storage) says: an Orca browser tab, or the system browser. */
    'notebook.open': {
      /**
       * `trustInlineDeps`: the person accepted a notebook whose inline metadata takes packages from outside the
       * default index. Without it such a sandbox start rejects with `inline_deps_review`, listing the entries.
       */
      input: { path: string; workspaceId: string | null; trustInlineDeps?: boolean }
      /** `envWarning`: the server shown still runs in another env than the one the notebook resolves to now. */
      output: { url: string; port: number; warning: 'marimo-only' | null; envWarning?: string }
    }
    /**
     * Finds the notebook whose text hashes to `hash` (SHA-256 hex of the UTF-8 text, as the badge editor computes
     * it) among the project and library notebooks. One match is opened exactly as `notebook.open` does it
     * (`opened`); no match gives `candidates: []`, several give them all and open nothing. `skipped` counts
     * candidate files that could not be read.
     */
    'notebook.openByText': {
      input: { hash: string }
      /** `truncated`: a folder had more notebooks than the listing reads (500), so some were not compared. */
      output:
        | { opened: string; skipped: number; truncated: boolean }
        | { candidates: string[]; skipped: number; truncated: boolean }
    }
    /** Every marimo server running on this computer: ones this plugin started (`owned`, with a url) and foreign ones. */
    'runtimes.list': {
      input: Record<string, never>
      output: { rows: RuntimeRow[] }
    }
    /** Shows a server this plugin started again, as `openIn` says: an Orca browser tab, or the system browser. */
    'runtime.reopen': {
      input: { port: number }
      output: { ok: true }
    }
    /**
     * Starts an agent in the server's workspace, told how to reach the notebook with `marimo pair`: the prompt
     * names the server's address and its token file, never the token. Rejects `pair_unavailable` when the env's
     * marimo has no `pair execute` command.
     */
    'runtime.pair': {
      input: { port: number; agent: PairAgent }
      output: { terminalId: string }
    }
    /** Closes the terminal of a server this plugin started, and forgets it and its token file. */
    'runtime.stop': {
      input: { port: number }
      output: { ok: true }
    }
    /**
     * The third-party imports of a notebook that its env cannot import, found by running
     * `<env>/bin/python scan_imports.py`. `mode` is `sandbox` for an inline-deps notebook (scanned
     * with the default env's Python), else `env`. `guess` is the editable package name.
     */
    'packages.missing': {
      input: { notebook: string }
      output: {
        envId: string
        mode: 'sandbox' | 'env'
        missing: MissingPackage[]
      }
    }
    /** The plan `uv pip install -p <env> ...`; rejects `env_locked` when the env is locked. */
    'packages.planInstall': {
      input: { envId: string; packages: string[] }
      output: CommandPlan
    }
    /** The plan `uv add --script <notebook> ...`; it edits the notebook file. */
    'packages.planInlineDep': {
      input: { notebook: string; packages: string[] }
      output: CommandPlan
    }
    /** The packages installed in an env: `uv pip list`. Read-only, so a locked env is fine. */
    'packages.installed': {
      input: { envId: string }
      output: { packages: InstalledPackage[] }
    }
    /** What installing `spec` (a name, or a name with extras or a version specifier) would change: `uv pip install --dry-run`. Read-only: allowed on a locked env. */
    'packages.preview': {
      input: { envId: string; spec: string }
      /** `needsBuild`: it needs a package published only as source, whose build code a preview must not run. */
      output: { changes: PackageChange[]; needsBuild?: true }
    }
    /** The plan `uv pip install -p <env> -r <file>`; `file` must be an absolute path. Rejects `env_locked` when the env is locked. */
    'packages.planFromFile': {
      input: { envId: string; file: string }
      output: CommandPlan
    }
    /** The plan `uv pip uninstall -p <env> <name>`; rejects `env_locked` when the env is locked. */
    'packages.planUninstall': {
      input: { envId: string; name: string }
      output: CommandPlan
    }
    /** `uv pip check` on an env: whether its installed packages are compatible, and what is not. Read-only. */
    'packages.health': {
      input: { envId: string }
      output: { ok: boolean; problems: string[] }
    }
    /**
     * Outdated packages of an env (`uv pip list --outdated`, which asks PyPI), marimo's installed and
     * latest version (`latest` is null when the env has no marimo), the notebooks of the focused
     * workspace and the library made with a marimo older than the installed one, and when the undo
     * snapshot of the last upgrade was taken (null without one). Each outdated row says in `heldBackBy`
     * which installed packages' requirements forbid its latest version (null when none does or the check
     * could not run). Read-only: a locked env is fine.
     */
    'updates.list': {
      input: { envId: string }
      output: {
        outdated: OutdatedRow[]
        marimo: { installed: string; latest: string | null }
        olderNotebooks: string[]
        snapshot: { at: number } | null
      }
    }
    /**
     * The plan `uv pip install -p <env> --upgrade-package <n> ... <n> ...`: one command for all names,
     * with a dry-run's every change as a warning, `Breaks <dependent> (needs ...)` for each installed
     * package the new versions would break, and a closing `uv pip check`. Names are PyPI requirements.
     * Dry run and command use `--no-build`, so a release published only as source is left out, or rejects
     * `needs_build` when nothing else fits. Rejects `env_locked`.
     */
    'updates.planUpgrade': {
      input: { envId: string; names: string[] }
      output: CommandPlan
    }
    /** The plan `uv pip install -p <env> <name>==<version>`, with the same break warnings and closing `uv pip check`. Rejects `env_locked`. */
    'updates.planPin': {
      input: { envId: string; name: string; version: string }
      output: CommandPlan
    }
    /** The plan `uv pip install -p <env> -r <snapshot file>`; rejects `no_snapshot` and `env_locked`. */
    'updates.planUndo': {
      input: { envId: string }
      output: CommandPlan
    }
    /**
     * The optional extras of an installed package, from `python/extras.py` run with the env's own Python:
     * each with the names it requires and how many are installed. `error: 'not_installed'` when the env has no
     * such package, so there is no metadata to read. `dist` is a bare PyPI name. Read-only: a locked env is fine.
     */
    'extras.list': {
      input: { envId: string; dist: string }
      output: { dist: string; version: string; extras: ExtraInfo[] } | { dist: string; error: 'not_installed' }
    }
    /**
     * The plan `uv pip install -p <env> '<dist>[<extra>]'`, closing with `uv pip check`; its warnings say the
     * counts are approximate. `dist` is a bare PyPI name, `extra` a plain extra name. Rejects `env_locked`.
     */
    'extras.planAdd': {
      input: { envId: string; dist: string; extra: string }
      output: CommandPlan
    }
    /** The local workspaces, for choosing where to copy a library notebook. */
    'workspaces.list': {
      input: Record<string, never>
      output: { workspaces: { id: string; name: string; project: string | null; path: string }[] }
    }
    /** The library folder, whether a workspace sits exactly on it (registered with Orca) and whether it has a `.git`. */
    'library.status': {
      input: Record<string, never>
      output: { path: string; registered: boolean; git: boolean }
    }
    /**
     * A new notebook `<library>/<name>.py`: the worker writes a minimal skeleton, then starts a sandbox marimo on
     * it and shows it in an Orca browser tab. Rejects `invalid_name`, `exists`, `invalid_path` (a relative
     * library setting), and `env_missing` / `no_workspace` before it writes anything.
     */
    'library.new': {
      input: { name: string }
      output: { path: string; url: string; port: number; warning: 'marimo-only' | null }
    }
    /**
     * The plan to copy the marimo notebook `src` into `destDir` (both absolute): kind `copy`, run with
     * `plan.run` without a terminal. Rejects `invalid_path` and `exists` (the target is already there).
     */
    'library.planCopy': {
      input: { src: string; destDir: string }
      output: CommandPlan
    }
    /** The plan `orca repo add --path <library> --kind folder`; rejects `orca_missing` without an Orca CLI, `exists` when already added. */
    'library.planRegister': {
      input: Record<string, never>
      output: CommandPlan
    }
    /** The plan `git -C <library> init`; rejects `exists` when the library already has a `.git`. */
    'library.planGitInit': {
      input: Record<string, never>
      output: CommandPlan
    }
    /** The focused workspace and its project, both null when none is focused. */
    'workspace.current': {
      input: Record<string, never>
      output: { workspaceId: string | null; projectId: string | null }
    }
  }
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface PluginPanelEvents {}
}
