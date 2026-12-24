/**
 * Quote one argument so that sh, bash, zsh and fish all read it as the same single word: these lines are
 * typed into the user's own shell, and fish (unlike the others) treats `\'` and `\\` as escapes inside single
 * quotes. So runs without a backslash or single quote are single-quoted, and those two are written outside:
 * a single quote as `\'`, a backslash as `"\\"` (not a bare `\\`, so that bash's `!` history scanner never
 * sees `\\'`). Control characters are kept as they are, and quoting does not disarm them: a terminal acts on them
 * as keys. So a line is only typed through `openTerminal`, which refuses them.
 */
export function shellQuote(arg: string): string {
  if (arg === '') return `''`
  return arg
    .split(/([\\'])/)
    .map((part) => {
      if (part === '') return ''
      if (part === '\\') return `"\\\\"`
      if (part === `'`) return `\\'`
      return `'${part}'`
    })
    .join('')
}

/** Join an argv into one command line, quoting every part (including the command). */
export function joinCommand(argv: string[]): string {
  return argv.map(shellQuote).join(' ')
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/** Whether `text` holds a character a terminal may take as a key or an escape instead of as text. */
export const hasControlChar = (text: string): boolean => CONTROL.test(text)
