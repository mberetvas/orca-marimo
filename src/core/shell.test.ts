import { assert, test } from 'orca/testing'
import { hasControlChar, joinCommand, shellQuote } from './shell'

test('quotes spaces and single quotes', () => {
  assert.equal(shellQuote("/tmp/Orca Marimo/it's.py"), `'/tmp/Orca Marimo/it'\\''s.py'`)
  assert.equal(shellQuote('plain'), `'plain'`)
  assert.equal(joinCommand(['uv', 'pip', 'list', '-p', '/a b']), `'uv' 'pip' 'list' '-p' '/a b'`)
})

/**
 * Reads one word the way a shell's quoting rules do, for the syntax `shellQuote` may write. `fish` makes `\'`
 * and `\\` escapes inside single quotes; POSIX shells take everything there literally.
 */
function readWord(word: string, shell: 'posix' | 'fish'): string {
  let out = ''
  let quote = ''
  for (let i = 0; i < word.length; i++) {
    const c = word[i]
    const next = word[i + 1] ?? ''
    if (quote === `'`) {
      if (c === `'`) quote = ''
      else if (shell === 'fish' && c === '\\' && (next === `'` || next === '\\')) out += word[++i]
      else out += c
    } else if (quote === '"') {
      if (c === '"') quote = ''
      else if (c === '\\' && (next === '"' || next === '\\' || next === '$')) out += word[++i]
      else {
        assert.ok(c !== '$' && c !== '`' && c !== '!', `live ${c} in double quotes: ${word}`)
        out += c
      }
    } else if (c === `'` || c === '"') quote = c
    else {
      assert.ok(c === '\\' && (next === `'` || next === '\\'), `unquoted ${c}: ${word}`)
      out += word[++i]
    }
  }
  assert.equal(quote, '', `unterminated quote: ${word}`)
  return out
}

test('sh and fish quoting rules both read a hostile string back as it was', () => {
  const hostile = [
    `/ws/x\\';touch PWNED;#.py`,
    `\\`,
    `end\\`,
    `two\\\\`,
    `\\'`,
    `'`,
    `'''`,
    `a\\!b`,
    '$(touch x) `touch y` $HOME',
    'a;b # c',
    'new\nline\ttab',
    '-rf',
    '~/x',
    '!!',
    'é 日本 🎉',
    ''
  ]
  for (const s of hostile) {
    assert.equal(readWord(shellQuote(s), 'posix'), s)
    assert.equal(readWord(shellQuote(s), 'fish'), s)
  }
})

test('writes backslashes and single quotes outside the single quotes', () => {
  assert.equal(shellQuote(''), `''`)
  assert.equal(shellQuote(`a\\b'c`), `'a'"\\\\"'b'\\''c'`)
})

test('hasControlChar finds C0, DEL and C1 characters, and leaves ordinary paths alone', () => {
  for (const c of ['\u0000', '\u0003', '\t', '\n', '\r', '\u0015', '\u001b', '\u007f', '\u009b']) {
    assert.ok(hasControlChar(`/w/a${c}b.py`), JSON.stringify(c))
  }
  for (const s of ['', "/w/Orca Marimo/it's $(x).py", '/w/é 日本 🎉.py']) assert.ok(!hasControlChar(s), s)
})
