// The output of python/check_constraints.py: which installed packages an upgrade would break.
import { normalizePackageName } from './envs'

/** One installed package's requirement on a package, with the version that would be installed. */
export interface Constraint {
  package: string
  to: string
  dependent: string
  /** The whole requirement, e.g. `>=10.21.2,<12`. */
  requires: string
  /** The specifiers of `requires` the version fails, e.g. `<12`; for an unverifiable one, as `requires`. */
  violated: string
  /** Set when the helper could not read the dependent at all (no package or requirement then). */
  reason?: string
}
export interface Constraints {
  conflicts: Constraint[]
  unverifiable: Constraint[]
}

function readConstraint(value: unknown): Constraint {
  const v = value as Record<string, unknown> | null
  if (
    v === null ||
    typeof v !== 'object' ||
    typeof v.package !== 'string' ||
    typeof v.to !== 'string' ||
    typeof v.dependent !== 'string' ||
    typeof v.requires !== 'string'
  ) {
    throw new Error('Unexpected entry in the requirements check output')
  }
  return {
    package: v.package,
    to: v.to,
    dependent: v.dependent,
    requires: v.requires,
    violated: typeof v.violated === 'string' ? v.violated : v.requires,
    ...(typeof v.reason === 'string' ? { reason: v.reason } : {})
  }
}

/** The helper's stdout; throws when it is not the expected JSON. */
export function parseConstraints(stdout: string): Constraints {
  const data = JSON.parse(stdout) as { conflicts?: unknown; unverifiable?: unknown } | null
  if (data === null || !Array.isArray(data.conflicts) || !Array.isArray(data.unverifiable)) {
    throw new Error('Unexpected output from the requirements check')
  }
  return { conflicts: data.conflicts.map(readConstraint), unverifiable: data.unverifiable.map(readConstraint) }
}

/** `Breaks marimo (needs pymdown-extensions>=10.21.2,<12)`. */
export const breakWarning = (c: Constraint): string => `Breaks ${c.dependent} (needs ${c.package}${c.requires})`

/** `Could not check marimo's requirement pymdown-extensions===1`, or `Could not check broken-1.0: its metadata is unreadable`. */
export const unverifiableWarning = (c: Constraint): string =>
  c.reason === undefined
    ? `Could not check ${c.dependent}'s requirement ${c.package}${c.requires}`
    : `Could not check ${c.dependent}: ${c.reason}`

/** Per package (normalized name): the dependents that stop it, as `marimo (<12), other (<13)`. */
export function heldBackLabels(conflicts: Constraint[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const c of conflicts) {
    const key = normalizePackageName(c.package)
    const label = `${c.dependent} (${c.violated})`
    out.set(key, out.has(key) ? `${out.get(key)}, ${label}` : label)
  }
  return out
}
