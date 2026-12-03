import { assert, test } from 'orca/testing'
import { joinCommand, shellQuote } from './shell'

test('quotes spaces and single quotes', () => {
  assert.equal(shellQuote("/tmp/Orca Marimo/it's.py"), `'/tmp/Orca Marimo/it'\\''s.py'`)
  assert.equal(shellQuote('plain'), `'plain'`)
  assert.equal(joinCommand(['uv', 'pip', 'list', '-p', '/a b']), `'uv' 'pip' 'list' '-p' '/a b'`)
})
