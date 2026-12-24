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
 * `.py` file is edited outside marimo. Every part is quoted. A sandbox start runs `uv` in the workspace, whose
 * `uv.toml` or `pyproject.toml` could name another package index: `UV_NO_CONFIG` keeps those files out, while the
 * notebook's own `[tool.uv]` (which the plugin has reviewed) still counts. `env`, because fish and sh differ.
 */
export function buildLaunchCommand(args: {
  marimo: string
  mode: 'sandbox' | 'env'
  port: number
  tokenFile: string
  notebook: string
}): string {
  return joinCommand([
    ...(args.mode === 'sandbox' ? ['/usr/bin/env', 'UV_NO_CONFIG=1'] : []),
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

const URL_AT = /(https?):\/\/(?:localhost|127\.0\.0\.1):(\d+)(\S*)/
const TOKEN_PARAM = 'access_token='

/**
 * The URL marimo printed, with the access token, in canonical form: `http://127.0.0.1:<port>/?access_token=<token>`
 * (marimo prints no `/` before the `?`; the slash is the form a browser sends anyway). It prints `localhost`,
 * which a browser may resolve to `::1`, where marimo does not listen and another program could: the token only
 * goes to `127.0.0.1`. Only a line holding `URL:` counts: terminal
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
    const url = `${found[1]}://127.0.0.1:${found[2]}` + (rest.startsWith('/') ? rest : `/${rest}`)
    const at = url.indexOf(TOKEN_PARAM)
    if (at === -1) return `${url}${url.includes('?') ? '&' : '?'}${TOKEN_PARAM}${token}`
    const given = url.slice(at + TOKEN_PARAM.length).split('&')[0]
    return given === token ? url : url.slice(0, at + TOKEN_PARAM.length) + token + url.slice(at + TOKEN_PARAM.length + given.length)
  }
  return null
}

/** `url` without its `access_token` parameter: what may be stored, returned or shown. */
export function stripToken(url: string): string {
  return url.replace(/([?&])access_token=[^&#]*(&?)/g, (_, lead: string, more: string) => (more ? lead : ''))
}

/** `url` with `token` as its `access_token`. Build it only at the moment a browser needs it. */
export function withToken(url: string, token: string): string {
  const base = stripToken(url)
  return `${base}${base.includes('?') ? '&' : '?'}${TOKEN_PARAM}${token}`
}

/**
 * `text` (command output, terminal lines) fit to show: every `access_token=` value is replaced, and so is
 * `token` itself wherever it stands, also when a terminal wrapped it over several lines.
 */
export function redactTokens(text: string, token = ''): string {
  let out = text
  // A very short string is no token (real ones are 48 characters) and would blank ordinary words.
  if (token.length >= 6) {
    const chars = [...token].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    out = out.replace(new RegExp(chars.join('(?:\\r?\\n)?'), 'g'), '<redacted>')
  }
  return out.replace(/access_token=[^&#\s"']*/g, 'access_token=<redacted>')
}

/** The `orca tab create --worktree` selector of a workspace. A folder id is unverified: callers retry with `active`. */
export function tabSelector(ws: { kind: 'worktree' | 'folder'; path: string; id: string }): string {
  return ws.kind === 'folder' ? `folder:${ws.id}` : `path:${ws.path}`
}
