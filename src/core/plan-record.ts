// How a plan's terminal command reports back. Orca tells a plugin nothing when a command ends, so the line
// itself appends one word per step to a private file. Only `&&`, `||` and `echo`: the line is typed into the
// user's own shell, and `$?` (sh) and `$status` (fish) differ.
import { shellQuote } from './shell'

const DONE = 'done'
const FAILED = 'failed'

/** `a && echo done >> f && b && echo done >> f || echo failed >> f`. */
export function recordedCommand(commands: string[], file: string): string {
  const to = `>> ${shellQuote(file)}`
  return `${commands.map((c) => `${c} && echo ${DONE} ${to}`).join(' && ')} || echo ${FAILED} ${to}`
}

export type Outcome =
  | { state: 'running' }
  | { state: 'ok' }
  /** `step` is the 1-based command that failed. */
  | { state: 'failed'; step: number }

/** What the file says about a plan of `steps` commands; an absent file is an empty text. */
export function readOutcome(text: string, steps: number): Outcome {
  const lines = text.split('\n').map((l) => l.trim())
  const done = lines.filter((l) => l === DONE).length
  if (lines.includes(FAILED)) return { state: 'failed', step: done + 1 }
  return done >= steps ? { state: 'ok' } : { state: 'running' }
}
