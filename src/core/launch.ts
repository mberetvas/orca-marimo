import { pluginError } from './errors'
import { joinCommand } from './shell'

/** The first port from `start` that is neither in `taken` nor busy on this machine. */
export async function findFreePort(
  isFree: (port: number) => Promise<boolean>,
  taken: number[],
  start = 2718,
  tries = 50
): Promise<number> {
  for (let port = start; port < start + tries; port++) {
    if (!taken.includes(port) && (await isFree(port))) return port
  }
  throw pluginError('marimo_start_failed', `No free port found from ${start} to ${start + tries - 1}`)
}

/**
 * The shell line that starts marimo for one notebook. `--no-sandbox` matters in env mode: without
 * it marimo can prompt in an unattended terminal and hang. `--watch` reloads the notebook when the
 * `.py` file is edited outside marimo. Every part is quoted.
 */
export function buildLaunchCommand(args: {
  marimo: string
  mode: 'sandbox' | 'env'
  port: number
  tokenFile: string
  notebook: string
}): string {
  return joinCommand([
    args.marimo,
    'edit',
    '--headless',
    '--watch',
    ...(args.mode === 'sandbox' ? ['--sandbox', 'uv'] : ['--no-sandbox']),
    '--skip-update-check',
    '--port',
    String(args.port),
    '--token-password-file',
    args.tokenFile,
    args.notebook
  ])
}

const URL_AT = /(https?:\/\/(?:localhost|127\.0\.0\.1):(\d+))(\S*)/
const TOKEN_PARAM = 'access_token='

/**
 * The URL marimo printed, with the access token, in canonical form: `http://localhost:<port>/?access_token=<token>`
 * (marimo prints no `/` before the `?`; the slash is the form a browser sends anyway). Only a line holding `URL:` counts: terminal
 * output also holds the user's shell banner. A terminal wraps a long line, so a token cut short at
 * the end of a line is completed from the known token. Only a URL on `port`, the port the plugin
 * chose, counts: a stray URL from another local server, a port cut short by a narrow terminal and a
 * marimo that took another port are all ignored, so the token never goes to the wrong server.
 */
export function parseMarimoUrl(lines: string[], token: string, port: number): string | null {
  for (const line of lines) {
    if (!line.includes('URL:')) continue
    const found = URL_AT.exec(line)
    if (!found || found[2] !== String(port)) continue
    const rest = found[3]
    const url = found[1] + (rest.startsWith('/') ? rest : `/${rest}`)
    const at = url.indexOf(TOKEN_PARAM)
    if (at === -1) return `${url}${url.includes('?') ? '&' : '?'}${TOKEN_PARAM}${token}`
    const given = url.slice(at + TOKEN_PARAM.length).split('&')[0]
    return given === token ? url : url.slice(0, at + TOKEN_PARAM.length) + token + url.slice(at + TOKEN_PARAM.length + given.length)
  }
  return null
}

/** The `orca tab create --worktree` selector of a workspace. A folder id is unverified: callers retry with `active`. */
export function tabSelector(ws: { kind: 'worktree' | 'folder'; path: string; id: string }): string {
  return ws.kind === 'folder' ? `folder:${ws.id}` : `path:${ws.path}`
}
