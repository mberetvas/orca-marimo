import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { nodeFs } from '../worker/fs'
import { buildLaunchCommand, findFreePort, parseMarimoUrl, tabSelector, redactTokens, stripToken, withToken } from './launch'

const fixtureDir = fileURLToPath(new URL('../../test/fixtures/', import.meta.url))
const lines = async (name: string) => (await nodeFs.readText(`${fixtureDir}${name}`)).split('\n')

test('buildLaunchCommand quotes every part and uses --no-sandbox in env mode', () => {
  assert.equal(
    buildLaunchCommand({
      marimo: '/e/bin/marimo',
      mode: 'env',
      port: 2718,
      tokenFile: '/r/2718.token',
      notebook: "/tmp/Orca Marimo/it's.py"
    }),
    "'/e/bin/marimo' 'edit' '--headless' '--watch' '--no-sandbox' '--skip-update-check' '--port' '2718' '--token-password-file' '/r/2718.token' '/tmp/Orca Marimo/it'\\''s.py'"
  )
})

test('buildLaunchCommand in sandbox mode uses --sandbox uv and never --no-sandbox', () => {
  const cmd = buildLaunchCommand({
    marimo: '/e/bin/marimo',
    mode: 'sandbox',
    port: 2718,
    tokenFile: '/r/2718.token',
    notebook: '/n.py'
  })
  assert.ok(cmd.includes("'--watch'"))
  assert.ok(cmd.includes("'--sandbox' 'uv'"))
  assert.ok(cmd.startsWith("'/usr/bin/env' 'UV_NO_CONFIG=1' '/e/bin/marimo' 'edit'"), cmd)
  assert.ok(!cmd.includes('--no-sandbox'))
})

test('findFreePort skips taken and busy ports', async () => {
  assert.equal(await findFreePort(async (p) => p !== 2719, [2718]), 2720)
  assert.equal(await findFreePort(async () => true, []), 2718)
})

test('findFreePort gives up after the given number of tries', async () => {
  await assert.rejects(findFreePort(async () => false, [], 2718, 3), /free port/)
})

test('parseMarimoUrl reads the URL line of real marimo output', async () => {
  const expected = 'http://127.0.0.1:2799/?access_token=spiketoken123'
  assert.equal(parseMarimoUrl(await lines('marimo-headless-start.txt'), 'spiketoken123', 2799), expected)
  assert.equal(parseMarimoUrl(await lines('marimo-headless-start-tty.txt'), 'spiketoken123', 2799), expected)
})

test('parseMarimoUrl builds the canonical form: a slash before the query, whether or not marimo printed one', () => {
  assert.equal(parseMarimoUrl(['URL: http://localhost:2718?access_token=tk'], 'tk', 2718), 'http://127.0.0.1:2718/?access_token=tk')
  assert.equal(parseMarimoUrl(['URL: http://localhost:2718/?access_token=tk'], 'tk', 2718), 'http://127.0.0.1:2718/?access_token=tk')
  assert.equal(parseMarimoUrl(['URL: http://localhost:2718/'], 'tk', 2718), 'http://127.0.0.1:2718/?access_token=tk')
})

test('parseMarimoUrl returns null without a URL: line', () => {
  assert.equal(parseMarimoUrl(['starting...'], 't', 2718), null)
  assert.equal(parseMarimoUrl(['see http://localhost:2718 for docs'], 't', 2718), null)
})

test('parseMarimoUrl ignores a shell banner and finds a later URL line', () => {
  const out = ['Welcome back', 'Docs: https://example.com/x', '  ➜  URL: http://127.0.0.1:2720?access_token=t']
  assert.equal(parseMarimoUrl(out, 't', 2720), 'http://127.0.0.1:2720/?access_token=t')
})

test('parseMarimoUrl adds a missing token with ? or &', () => {
  assert.equal(parseMarimoUrl(['URL: http://localhost:2718'], 'tk', 2718), 'http://127.0.0.1:2718/?access_token=tk')
  assert.equal(parseMarimoUrl(['URL: http://localhost:2718/?x=1'], 'tk', 2718), 'http://127.0.0.1:2718/?x=1&access_token=tk')
})

test('parseMarimoUrl completes a token cut short by a wrapped terminal line', () => {
  assert.equal(
    parseMarimoUrl(['  ➜  URL: http://localhost:2718?access_token=abcd', 'efgh'], 'abcdefgh', 2718),
    'http://127.0.0.1:2718/?access_token=abcdefgh'
  )
})

test('parseMarimoUrl skips a banner URL on another port and returns the line on the chosen port', () => {
  const out = ['  URL: http://localhost:9999', '  ➜  URL: http://localhost:2718?access_token=t']
  assert.equal(parseMarimoUrl(out, 't', 2718), 'http://127.0.0.1:2718/?access_token=t')
})

test('parseMarimoUrl returns null when the only URL is on another port', () => {
  assert.equal(parseMarimoUrl(['URL: http://localhost:9999'], 't', 2718), null)
  assert.equal(parseMarimoUrl(['  ➜  URL: http://localhost:27'], 't', 2718), null)
  assert.equal(parseMarimoUrl(['URL: http://localhost:27180'], 't', 2718), null)
})

test('tabSelector: path for a worktree, folder:<id> for a folder', () => {
  assert.equal(tabSelector({ kind: 'worktree', path: '/w/a b', id: 'w1' }), 'path:/w/a b')
  assert.equal(tabSelector({ kind: 'folder', path: '/f', id: 'f1' }), 'folder:f1')
})

test('stripToken and withToken: the token is only in the URL built for a browser', () => {
  assert.equal(stripToken('http://localhost:2718/?access_token=abc'), 'http://localhost:2718/')
  assert.equal(stripToken('http://localhost:2718?access_token=abc&file=a'), 'http://localhost:2718?file=a')
  assert.equal(stripToken('http://localhost:2718/?file=a&access_token=abc'), 'http://localhost:2718/?file=a')
  assert.equal(withToken('http://localhost:2718/', 'abc'), 'http://localhost:2718/?access_token=abc')
  assert.equal(withToken('http://localhost:2718/?file=a', 'abc'), 'http://localhost:2718/?file=a&access_token=abc')
})

test('redactTokens removes access_token values and the known token', () => {
  assert.equal(redactTokens('u ?access_token=abc&x=1'), 'u ?access_token=<redacted>&x=1')
  assert.equal(redactTokens('got s3c\nr3t here', 's3cr3t'), 'got <redacted> here')
})
