// "Pair with agent": starts an agent beside a running notebook, told how to reach it with `marimo pair`.
import { pluginError } from '../core/errors'
import { joinCommand, shellQuote } from '../core/shell'
import type { PairAgent, StoredRuntime } from '../protocol'
import type { Deps } from './deps'
import { findEnv } from './env-store'
import { liveRuntime } from './runtime-manager'

export const PAIR_AGENTS: readonly PairAgent[] = ['claude', 'codex', 'opencode', 'antigravity']

/**
 * One line, so no agent's input box sends it early. The address and token file are given because marimo's own
 * discovery is not documented for token-protected servers; the token itself is never in the prompt.
 */
export function pairPrompt(marimo: string, own: Pick<StoredRuntime, 'notebook' | 'url' | 'tokenFile'>): string {
  const target = `--url ${shellQuote(own.url)} --token-file ${shellQuote(own.tokenFile)}`
  return [
    `Pair with me on the marimo notebook ${JSON.stringify(own.notebook)}, which is running now.`,
    `First read the output of: ${joinCommand([marimo, 'pair', '--help'])}.`,
    // marimo 0.25 lists with `pair notebook list`, later versions with `pair list`.
    `Use the commands that help names for listing notebooks and for execute, each with: ${target}.`,
    'Never print or copy the content of the token file.',
    'Change the notebook only through marimo pair, not by editing its file.',
    'If the list is empty, ask me to open the notebook in a tab.',
    'Start by summarising its cells, then wait: do not run or change anything until I ask.'
  ].join(' ')
}

export async function pairWithAgent(deps: Deps, port: number, agent: PairAgent): Promise<{ terminalId: string }> {
  if (!PAIR_AGENTS.includes(agent)) throw pluginError('pair_unavailable', 'Choose one of the listed agents.')
  const own = await liveRuntime(deps, port)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(own.notebook)) {
    throw pluginError('pair_unavailable', 'The notebook path has control characters, so it cannot be put in a prompt.')
  }
  const env = await findEnv(deps, own.envId ?? 'default')
  if (!env) throw pluginError('env_missing', 'The env this server was started with is no longer listed.')
  const marimo = `${env.path}/bin/marimo`
  if ((await deps.run.run(marimo, ['pair', 'execute', '--help'])).code !== 0) {
    throw pluginError('pair_unavailable', `The marimo in env "${env.name}" has no "pair execute" command. Update marimo in the Packages tab, then restart the notebook.`)
  }
  return deps.orca.host.call('agent.launch', { workspaceId: own.workspaceId, agent, prompt: pairPrompt(marimo, own) })
}
