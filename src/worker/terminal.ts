// The one way to a terminal. The command is typed into the user's shell, where a control character is a key,
// quoted or not: Ctrl-U clears the line and a line break runs what follows. A file name can hold both.
import { pluginError } from '../core/errors'
import { hasControlChar } from '../core/shell'
import type { Deps } from './deps'

/** Rejects `invalid_path` when a terminal would act on `text` rather than take it as it is. */
export function assertTypeable(text: string): void {
  if (hasControlChar(text)) {
    throw pluginError(
      'invalid_path',
      'Nothing was run: a file or folder name has a control character (such as a line break) that a terminal would act on. Rename it first.'
    )
  }
}

/** `terminal.create`, only for a command that is safe to type. */
export async function openTerminal(
  deps: Deps,
  params: { workspaceId: string; title: string; command: string }
): Promise<{ terminalId: string }> {
  assertTypeable(params.command)
  return deps.orca.host.call('terminal.create', params)
}
