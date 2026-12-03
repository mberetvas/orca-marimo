/** Quote one argument for a POSIX shell: wrap in single quotes, escape embedded single quotes. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Join an argv into one command line, quoting every part (including the command). */
export function joinCommand(argv: string[]): string {
  return argv.map(shellQuote).join(' ')
}
