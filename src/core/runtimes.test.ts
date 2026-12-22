import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import type { StoredRuntime } from '../protocol'
import { nodeFs } from '../worker/fs'
import { isMarimoServer, liveServers, matchesOwnedServer, parseLsof, parsePs, reconcile } from './runtimes'

const fixture = (name: string) => nodeFs.readText(fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url)))
const PS = await fixture('ps.txt')
const LSOF = await fixture('lsof.txt')

test('parsePs reads `pid args` lines and skips blanks', () => {
  const all = parsePs(PS)
  assert.deepEqual(all[0], { pid: 1, args: '/sbin/launchd' })
  assert.equal(all.length, 9)
  assert.deepEqual(parsePs('\n  7 a b\nnot a line\n'), [{ pid: 7, args: 'a b' }])
})

test('isMarimoServer keeps the two marimo servers and drops the zsh, grep and helper lines', () => {
  const servers = parsePs(PS).filter((p) => isMarimoServer(p.args))
  assert.deepEqual(
    servers.map((p) => p.pid),
    [81450, 81451]
  )
})

test('isMarimoServer matches edit and run, uv run and python wrappers, not other marimo commands', () => {
  assert.ok(isMarimoServer('/e/bin/marimo edit --port 1 a.py'))
  assert.ok(isMarimoServer('/e/bin/marimo run a.py'))
  assert.ok(isMarimoServer('/e/bin/python3 /e/bin/marimo edit a.py'))
  assert.ok(isMarimoServer('uv run marimo edit a.py'))
  assert.ok(!isMarimoServer('/e/bin/marimo export html a.py'))
  assert.ok(!isMarimoServer('/e/bin/marimo --version'))
  assert.ok(!isMarimoServer('/usr/bin/vim marimoedit.py'))
  assert.ok(!isMarimoServer('/bin/sh -c marimo edit a.py'))
  assert.ok(!isMarimoServer('bash -c uv run marimo edit a.py'))
  assert.ok(!isMarimoServer('/opt/homebrew/bin/fish -c marimo run x.py'))
  assert.ok(!isMarimoServer('/usr/bin/rg marimo edit'))
  assert.ok(!isMarimoServer('/bin/ps -axo args marimo edit'))
})

test('parseLsof maps each pid to its listening ports, ignoring the f lines and the host part', () => {
  const map = parseLsof(LSOF)
  assert.deepEqual(map.get(81450), [2797])
  assert.deepEqual(map.get(81451), [2798])
  assert.deepEqual(map.get(676), [52371])
  assert.deepEqual(map.get(689), [7000, 5000])
  assert.deepEqual(map.get(2099), [42050])
  assert.equal(map.get(12345), undefined)
})

// The live capture of one marimo process (pid 25590): it listens on its --port 2719 and on five kernel sockets.
const MULTI_PS = '25590 /e/bin/python3 -m marimo edit --headless --skip-update-check --port 2719 --token-password-file /h/run/2719.token /w/a.py\n'
const MULTI_LSOF = ['p25590', ...[57842, 57843, 57844, 57845, 57846, 2719].flatMap((p) => ['f9', `n127.0.0.1:${p}`])].join('\n')

test('liveServers: one marimo process with six listening ports is one server, on its --port', () => {
  assert.deepEqual(liveServers(parsePs(MULTI_PS), parseLsof(MULTI_LSOF)), [
    { pid: 25590, port: 2719, args: parsePs(MULTI_PS)[0].args }
  ])
})

test('liveServers: --port=N is read too, and a --port that does not listen yields no row', () => {
  const eq = parsePs('7 /e/bin/marimo edit --port=2800 a.py')
  assert.deepEqual(liveServers(eq, new Map([[7, [51000, 2800]]])).map((s) => s.port), [2800])
  assert.deepEqual(liveServers(eq, new Map([[7, [51000, 51001]]])), [])
})

test('liveServers: a process without --port takes its lowest listening port; one that listens nowhere has no row', () => {
  const bare = parsePs('8 /e/bin/marimo edit a.py')
  assert.deepEqual(liveServers(bare, new Map([[8, [57846, 2718, 57842]]])).map((s) => s.port), [2718])
  assert.deepEqual(liveServers(bare, new Map()), [])
})

test('liveServers: the ps fixture gives its two servers, one row each', () => {
  assert.deepEqual(
    liveServers(parsePs(PS), parseLsof(LSOF)).map((s) => [s.pid, s.port]),
    [
      [81450, 2797],
      [81451, 2798]
    ]
  )
})

const stored = (port: number, startedAt: number): StoredRuntime => ({
  port,
  notebook: `/w/${port}.py`,
  terminalId: `t${port}`,
  workspaceId: 'w1',
  tokenFile: `/run/${port}.token`,
  url: `http://localhost:${port}?access_token=tok`,
  startedAt
})
const NOW = 1_000_000
const live = (
  pid: number,
  port: number,
  args = `/e/bin/marimo edit --port ${port} --token-password-file /run/${port}.token /w/${port}.py`
) => ({ pid, port, args })

test('reconcile: a stored port that is live is owned and carries the stored url', () => {
  const s = stored(2797, NOW - 600_000)
  const { rows, keep } = reconcile({ '2797': s }, [live(81450, 2797)], NOW)
  assert.deepEqual(rows, [
    {
      port: 2797,
      pid: 81450,
      notebook: '/w/2797.py',
      owned: true,
      url: s.url,
      terminalId: 't2797',
      startedAt: s.startedAt,
      state: 'running'
    }
  ])
  assert.deepEqual(keep, { '2797': s })
})

test('reconcile: a live server nobody stored is foreign, with no url and the notebook from its arguments', () => {
  const { rows, keep } = reconcile({}, [live(81451, 2798, '/e/bin/python3 /e/bin/marimo edit --headless --port 2798 --no-token /tmp/My Dir/b.py')], NOW)
  assert.deepEqual(rows, [
    { port: 2798, pid: 81451, notebook: '/tmp/My Dir/b.py', owned: false, url: null, terminalId: null, startedAt: null, state: 'running' }
  ])
  assert.deepEqual(keep, {})
  assert.equal(reconcile({}, [live(1, 3000, '/e/bin/marimo run --port 3000')], NOW).rows[0].notebook, null)
})

test('reconcile: a stored entry 61 s old with no live port is dropped from rows and keep', () => {
  const { rows, keep } = reconcile({ '2797': stored(2797, NOW - 61_000) }, [], NOW)
  assert.deepEqual(rows, [])
  assert.deepEqual(keep, {})
})

test('reconcile: a stored entry 10 s old with no live port is starting and kept', () => {
  const s = stored(2797, NOW - 10_000)
  const { rows, keep } = reconcile({ '2797': s }, [], NOW)
  assert.deepEqual(rows, [
    { port: 2797, pid: 0, notebook: '/w/2797.py', owned: true, url: s.url, terminalId: 't2797', startedAt: s.startedAt, state: 'starting' }
  ])
  assert.deepEqual(keep, { '2797': s })
})

test('reconcile: owned and foreign rows come back in port order, and one row per port', () => {
  const { rows } = reconcile(
    { '2800': stored(2800, NOW - 600_000) },
    [live(5, 2900), live(6, 2800), live(7, 2900)],
    NOW
  )
  assert.deepEqual(
    rows.map((r) => [r.port, r.owned]),
    [
      [2800, true],
      [2900, false]
    ]
  )
})

test('reconcile: a live server on a stored port is owned only when its arguments carry the stored token file', () => {
  const s = { ...stored(2718, NOW - 600_000), tokenFile: '/h/.orca-marimo/run/2718.token' }
  const foreign = reconcile({ '2718': s }, [live(9, 2718, '/e/bin/marimo edit --port 2718 /x/other.py')], NOW)
  assert.deepEqual(
    foreign.rows.map((r) => [r.port, r.owned, r.url, r.notebook]),
    [[2718, false, null, '/x/other.py']]
  )
  assert.equal('2718' in foreign.keep, false, 'the record of a server that is gone is not kept')
  const owned = reconcile(
    { '2718': s },
    [live(9, 2718, '/e/bin/marimo edit --port 2718 --token-password-file /h/.orca-marimo/run/2718.token /w/a.py')],
    NOW
  )
  assert.deepEqual(owned.rows.map((r) => [r.port, r.owned, r.url]), [[2718, true, s.url]])
  assert.deepEqual(owned.keep, { '2718': s })
})

test('matchesOwnedServer requires both the stored port and the stored token file in args', () => {
  const own = stored(2718, NOW)
  assert.equal(matchesOwnedServer(live(9, 2718), own), true)
  assert.equal(matchesOwnedServer(live(9, 2719, `/e/bin/marimo edit --port 2719 --token-password-file ${own.tokenFile} /w/a.py`), own), false)
  assert.equal(matchesOwnedServer(live(9, 2718, '/e/bin/marimo edit --port 2718 --no-token /w/a.py'), own), false)
})

test('reconcile: the owned server wins its port even when a foreign one comes first', () => {
  const s = stored(2718, NOW - 600_000)
  const foreign = live(1, 2718, '/x/bin/marimo edit --host 10.0.0.2 --port 2718 /x/other.py')
  const { rows, keep } = reconcile({ '2718': s }, [foreign, live(2, 2718)], NOW)
  assert.deepEqual(rows.map((r) => [r.pid, r.owned]), [[2, true]])
  assert.deepEqual(keep, { '2718': s })
})

test('reconcile: a stored server whose process exists but does not listen stays starting past STARTING_MS', () => {
  const s = stored(2718, NOW - 600_000)
  const { rows, keep } = reconcile({ '2718': s }, [], NOW, [live(9, 2718)])
  assert.deepEqual(rows.map((r) => [r.owned, r.state]), [[true, 'starting']])
  assert.deepEqual(keep, { '2718': s })
  // A shell that merely carries the command line is not the server.
  const shell = [{ args: `/bin/sh -c marimo edit --token-password-file ${s.tokenFile}` }]
  assert.deepEqual(reconcile({ '2718': s }, [], NOW, shell).keep, {})
})

test('reconcile: a foreign notebook path with spaces comes out whole', () => {
  const notebook = (args: string) => reconcile({}, [live(1, 3000, `/e/bin/marimo ${args}`)], NOW).rows[0].notebook
  const nb = '/Users/me/Orca Marimo/notebooks/a.py'
  assert.equal(notebook(`edit --headless --port 3000 --no-token ${nb}`), nb)
  assert.equal(notebook(`edit ${nb}`), nb)
  assert.equal(notebook(`edit --port=3000 ${nb} --headless`), nb)
  assert.equal(notebook('edit --headless --sandbox uv /w/My  analysis.py'), '/w/My  analysis.py')
  assert.equal(notebook('edit --token-password-file /Users/J Doe/run/1.token /w/a b.py'), '/w/a b.py')
  assert.equal(notebook('edit /w/Notes - 2024/a.py'), '/w/Notes - 2024/a.py')
  assert.equal(notebook('edit --no-token My analysis.py'), 'My analysis.py')
  assert.equal(notebook('edit --port 3000 My analysis.py --headless'), 'My analysis.py')
  assert.equal(notebook('edit --sandbox My analysis.py'), 'My analysis.py')
  assert.equal(notebook('edit Orca Marimo/notebooks/a.py'), 'Orca Marimo/notebooks/a.py')
  assert.equal(notebook('run --port 3000 /w/app one.py -- --input data.py'), '/w/app one.py')
  assert.equal(notebook('edit --port 3000 --headless /w/dir'), null)
})
