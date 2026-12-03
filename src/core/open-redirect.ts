/**
 * The URL the plugin may hand to a browser for its own server: http on localhost or 127.0.0.1, on exactly
 * the port the plugin chose. Anything else (a stray port, another host) is refused, so a token never goes
 * to a server that is not ours. Returns the URL as given, or null.
 */
export function ownServerUrl(url: string, port: number): string | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
  return parsed.protocol === 'http:' && local && parsed.port === String(port) ? url : null
}

const escapeAttr = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/**
 * A page that sends the browser to `url`: a meta refresh, and `location.replace` so the redirect page does
 * not stay in the history. The URL (and its token) lives in this file only, never in a command line.
 */
export function redirectHtml(url: string): string {
  const inScript = JSON.stringify(url).replaceAll('<', '\\u003c')
  return (
    '<!doctype html>\n<meta charset="utf-8">\n' +
    `<meta http-equiv="refresh" content="0;url=${escapeAttr(url)}">\n` +
    '<title>Opening marimo</title>\n' +
    `<script>location.replace(${inScript})</script>\n`
  )
}
