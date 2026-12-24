// The Packages tab's update requests: which packages are outdated, and the plans that upgrade,
// pin or undo. Every command is shown through PlanView and runs only after Confirm.
import type { OrcaWorkerApi } from 'orca/worker'
import { versionOf } from '../core/availability'
import { heldBackLabels } from '../core/constraints'
import { normalizePackageName } from '../core/envs'
import { pluginError } from '../core/errors'
import { changeLine } from '../core/packages'
import { joinCommand } from '../core/shell'
import { notebooksOlderThan } from '../core/versions'
import type { CommandPlan, NotebookInfo, PackageChange } from '../protocol'
import type { Deps } from '../worker/deps'
import { loadSnapshot, modifiableEnv, readableEnv, writeUndoFile } from '../worker/env-store'
import { savePlan } from '../worker/plans'
import {
  checkConstraints,
  cleanPin,
  cleanRequirements,
  constraintWarnings,
  listOutdated,
  PIN_HINT,
  pipCheckCommand,
  previewInstall
} from '../worker/uv-env'
import { focusedWorkspaceId } from '../worker/workspaces'
import { listNotebooks } from './notebooks'

/** The `name==version` pair of a change that leaves the package installed; none for a removal. */
const pairOf = (c: PackageChange): string[] => (c.to === null ? [] : [`${c.name}==${c.to}`])

/** `/home/u/proj/sub/a.py` -> `sub/a.py`: enough to tell two notebooks of one name apart. */
const shortPath = (p: string) => p.split('/').slice(-2).join('/')

export function registerUpdateHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  /** The notebooks of the focused workspace and the library: what the Notebooks tab lists by default. */
  const focusedNotebooks = async (): Promise<NotebookInfo[]> =>
    (await listNotebooks(deps, 'all', await focusedWorkspaceId(deps))).notebooks

  orca.panels.handle('updates.list', async ({ envId }) => {
    const env = await readableEnv(deps, envId)
    const found = await listOutdated(deps, env.path)
    // Which of the newer versions an installed package forbids (marimo needs pymdown-extensions<12).
    const verdict = await checkConstraints(deps, env.path, found.map((p) => `${p.name}==${p.latest}`))
    const held = 'failed' in verdict ? new Map<string, string>() : heldBackLabels(verdict.conflicts)
    const outdated = found.map((p) => ({ ...p, heldBackBy: held.get(normalizePackageName(p.name)) ?? null }))
    const row = outdated.find((p) => normalizePackageName(p.name) === 'marimo')
    let installed = row?.version ?? ''
    if (!row) {
      const v = await deps.run.run(`${env.path}/bin/marimo`, ['--version'])
      if (v.code === 0) installed = versionOf(v.stdout)
    }
    const latest = row ? row.latest : installed !== '' ? installed : null
    const olderNotebooks =
      installed === '' ? [] : notebooksOlderThan(await focusedNotebooks(), installed).map((n) => n.path)
    const snapshot = await loadSnapshot(deps, env.id)
    return {
      outdated,
      marimo: { installed, latest },
      olderNotebooks,
      snapshot: snapshot === null ? null : { at: snapshot.at }
    }
  })

  orca.panels.handle('updates.planUpgrade', async ({ envId, names }) => {
    const env = await modifiableEnv(deps, envId)
    const packages = cleanRequirements(names)
    // Every command is previewed in full: the dry-run lists every change, dependencies included.
    const changes = await previewInstall(deps, env.path, packages, { upgrade: true })
    if (changes.length === 0) {
      throw pluginError('pip_failed', `Nothing to update: ${packages.join(', ')} already up to date, not counting releases published only as source. ${PIN_HINT}`)
    }
    // Installed packages the new versions would break: `uv pip install` does not look at them. A
    // dependent this plan changes or removes is not one: uv resolved it together with the rest.
    const changed = new Set(changes.map((c) => normalizePackageName(c.name)))
    const verdict = await checkConstraints(deps, env.path, changes.flatMap(pairOf))
    const warnings = [...constraintWarnings(verdict, (d) => changed.has(normalizePackageName(d))), ...changes.map(changeLine)]
    const marimo = changes.find((c) => normalizePackageName(c.name) === 'marimo')
    if (marimo && packages.some((p) => normalizePackageName(p) === 'marimo')) {
      // The notebooks the new marimo would save in its own format: those made with an older one.
      const older = marimo.to === null ? [] : notebooksOlderThan(await focusedNotebooks(), marimo.to)
      if (older.length > 0) {
        warnings.push(`Updating marimo can rewrite these notebooks on next save: ${older.map((n) => shortPath(n.path)).join(', ')}`)
      }
      warnings.push('Restart running marimo servers to use the new version.')
    }
    // `--upgrade-package` takes one name per flag; the names themselves then say what to install.
    const upgrade = [...packages.flatMap((n) => ['--upgrade-package', n]), ...packages]
    return savePlan(deps, {
      title: packages.length === 1 ? `Update ${packages[0]} in ${env.name}` : `Update ${packages.length} packages in ${env.name}`,
      // `--no-build` like the dry run: without it uv could pick a source-only release the preview did not show.
      commands: [
        joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, '--no-build', ...upgrade]),
        pipCheckCommand(env.path)
      ],
      warnings,
      envId: env.id,
      kind: 'upgrade'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('updates.planPin', async ({ envId, name, version }) => {
    const env = await modifiableEnv(deps, envId)
    const { pkg, spec } = cleanPin(name, version)
    const verdict = await checkConstraints(deps, env.path, [spec])
    return savePlan(deps, {
      title: `Pin ${pkg} to ${version} in ${env.name}`,
      commands: [joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, spec]), pipCheckCommand(env.path)],
      warnings: [
        ...constraintWarnings(verdict),
        `Installs exactly ${pkg} ${version} from PyPI, replacing the installed version`,
        'A notebook that is already open may need a restart to see it'
      ],
      envId: env.id,
      // Like an upgrade it changes installed versions, so running it takes the undo snapshot first.
      kind: 'upgrade'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('updates.planUndo', async ({ envId }) => {
    const env = await modifiableEnv(deps, envId)
    const { file, snapshot, drops } = await writeUndoFile(deps, env)
    return savePlan(deps, {
      title: `Undo the last update of ${env.name}`,
      commands: [joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, '-r', file])],
      warnings: [
        `Puts back the package versions from before the last update (${new Date(snapshot.at).toISOString()})`,
        'Packages added since then stay installed'
      ],
      envId: env.id,
      kind: 'undo',
      ...(drops === undefined ? {} : { undoDrops: drops })
    } satisfies Omit<CommandPlan, 'id'>)
  })
}
