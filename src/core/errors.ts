import type { PluginErrorCode } from '../protocol'

/** An error carrying one of the plugin's own codes; the message is what the panel shows. */
export function pluginError(code: PluginErrorCode, message: string): Error & { code: PluginErrorCode } {
  return Object.assign(new Error(message), { code })
}

/** How much of a failed command's output reaches the panel. */
const MAX_ERROR_CHARS = 600

/** The readable part of a failed uv run: its output without the "Using Python ..." status line. */
export function uvFailure(what: string, r: { code: number; stdout: string; stderr: string }): Error {
  const text = (r.stderr || r.stdout)
    .split('\n')
    .filter((l) => l.trim() !== '' && !/^Using (CPython|Python)\b/.test(l))
    .join('\n')
    .trim()
  return pluginError('pip_failed', (text || `${what} failed (exit ${r.code})`).slice(0, MAX_ERROR_CHARS))
}
