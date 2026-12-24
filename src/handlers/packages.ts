// The Packages tab's requests: which imports a notebook is missing, and the plans that install them.
import type { OrcaWorkerApi } from 'orca/worker'
import { normalizePackageName } from '../core/envs'
import { pluginError } from '../core/errors'
import { entryList, inlineDependencies, outsideIndexEntries } from '../core/notebook'
import { joinCommand } from '../core/shell'
import type { CommandPlan } from '../protocol'
import type { Deps } from '../worker/deps'
import { modifiableEnv, readableEnv } from '../worker/env-store'
import { savePlan } from '../worker/plans'
import { resolveNotebookEnv } from '../worker/runtime-manager'
import {
  assertAbsolutePath,
  checkHealth,
  cleanPackages,
  cleanRequirements,
  listInstalled,
  previewInstall,
  scanImports
} from '../worker/uv-env'

export function registerPackageHandlers(orca: OrcaWorkerApi, deps: Deps): void {
  orca.panels.handle('packages.missing', async ({ notebook }) => {
    assertAbsolutePath(notebook, 'notebook path')
    // The same env the notebook launches in; a sandbox notebook is scanned with the default env's Python.
    const { launch } = await resolveNotebookEnv(deps, notebook, null)
    let missing = await scanImports(deps, launch.env.path, notebook)
    if (launch.mode === 'sandbox') {
      // A sandbox installs what the script block declares, so those rows are not missing.
      const declared = new Set(inlineDependencies(await deps.fs.readText(notebook, 1024 * 1024)).map(normalizePackageName))
      missing = missing.filter((m) => m.guess === '' || !declared.has(normalizePackageName(m.guess)))
    }
    return { envId: launch.env.id, mode: launch.mode, missing }
  })

  orca.panels.handle('packages.planInstall', async ({ envId, packages }) => {
    const env = await modifiableEnv(deps, envId)
    const names = cleanRequirements(packages)
    return savePlan(deps, {
      title: `Install ${names.join(', ')} into ${env.name}`,
      commands: [joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, ...names])],
      warnings: ['Downloads the packages from PyPI', 'A notebook that is already open may need a restart to see them'],
      envId: env.id,
      kind: 'install'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('packages.planInlineDep', async ({ notebook, packages }) => {
    assertAbsolutePath(notebook, 'notebook path')
    const names = cleanRequirements(packages)
    // The whole file: uv resolves what the notebook already asks for too, and builds what is only source.
    const text = await deps.fs.readText(notebook).catch(() => {
      throw pluginError('invalid_path', `${notebook} cannot be read`)
    })
    const outside = outsideIndexEntries(text)
    return savePlan(deps, {
      title: `Add ${names.join(', ')} to the notebook's inline dependencies`,
      commands: [joinCommand(['uv', 'add', '--no-config', '--script', notebook, ...names])],
      warnings: [
        'This edits the notebook file.',
        'Downloads the packages from PyPI',
        ...(outside.length === 0
          ? []
          : [
              `The notebook already has entries that can fetch and run code from outside the default package index, and this command uses them:\n${entryList(outside)}\nConfirm only if you trust this file.`
            ])
      ],
      kind: 'inline-dep'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('packages.installed', async ({ envId }) => {
    const env = await readableEnv(deps, envId)
    return { packages: await listInstalled(deps, env.path) }
  })

  orca.panels.handle('packages.preview', async ({ envId, spec }) => {
    // Read-only: the lock does not apply, only a name uv could read as a flag does not pass.
    const env = await readableEnv(deps, envId)
    const [name] = cleanRequirements([spec])
    try {
      return { changes: await previewInstall(deps, env.path, [name]) }
    } catch (e) {
      if ((e as { code?: string } | null)?.code !== 'needs_build') throw e
      return { changes: [], needsBuild: true as const }
    }
  })

  orca.panels.handle('packages.planFromFile', async ({ envId, file }) => {
    const env = await modifiableEnv(deps, envId)
    assertAbsolutePath(file, 'requirements file path')
    return savePlan(deps, {
      title: `Install packages from ${file.slice(file.lastIndexOf('/') + 1)} into ${env.name}`,
      commands: [joinCommand(['uv', 'pip', 'install', '--no-config', '-p', env.path, '-r', file])],
      warnings: ['Installs whatever the file lists. It can name URLs, folders or another package index, and building those runs their code: check it first.', 'A notebook that is already open may need a restart to see them'],
      envId: env.id,
      kind: 'install'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('packages.planUninstall', async ({ envId, name }) => {
    const env = await modifiableEnv(deps, envId)
    const [pkg] = cleanPackages([name])
    return savePlan(deps, {
      title: `Uninstall ${pkg} from ${env.name}`,
      commands: [joinCommand(['uv', 'pip', 'uninstall', '--no-config', '-p', env.path, pkg])],
      warnings: [
        `Removes ${pkg} from the env`,
        ...(normalizePackageName(pkg) === 'marimo' ? ['Without marimo this env cannot open notebooks'] : [])
      ],
      envId: env.id,
      kind: 'uninstall'
    } satisfies Omit<CommandPlan, 'id'>)
  })

  orca.panels.handle('packages.health', async ({ envId }) => {
    const env = await readableEnv(deps, envId)
    return checkHealth(deps, env.path)
  })
}
