import { atom, read, set } from 'orca'

/** Human-readable message for any caught error. */
export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export interface QueryState<T> {
  data: T
  /** Optional scope key (e.g. envId or `${envId}\0${dist}`) that this state belongs to. */
  key: string | null
  error: string | null
  loading: boolean
}

export interface QueryOptions {
  /** Initial `loading` flag (default false; pass true for queries started immediately on mount). */
  initialLoading?: boolean
  /** Atom persistence mode (forwarded to Orca's `atom`). */
  persist?: 'memory' | 'plugin' | 'storage'
  /** Keep existing `data` while reloading the same key (default true). */
  keepDataOnReload?: boolean
}

export interface RunOptions {
  /** Scope key for this request; changing keys resets `data` to `initial` while loading. */
  key?: string | null
}

export type QueryResult<T> = { ok: true; data: T } | { ok: false; stale: boolean }

export interface Query<T> {
  /** Read the current state (reactive inside Orca components). */
  read(): QueryState<T>
  /** Read the current state only if it belongs to `key`; otherwise `null`. */
  readFor(key: string): QueryState<T> | null
  /**
   * Run an async fetch with stale-response protection.
   * Superseded calls do not touch state and resolve to `{ ok: false, stale: true }`.
   */
  run(fetcher: () => Promise<T>, options?: RunOptions): Promise<QueryResult<T>>
  /** Mark as loading (preserving current data, clearing error) before the actual fetch starts. */
  markLoading(): void
  /** Cancel any in-flight request and reset state to `initial` (or `data`). */
  reset(data?: T): void
}

/**
 * Encapsulates an Orca atom holding async query state (`data`, `key`, `error`, `loading`)
 * together with a monotonic token guard so stale responses never overwrite newer ones.
 */
export function createQuery<T>(name: string, initial: T, options: QueryOptions = {}): Query<T> {
  const { initialLoading = false, persist, keepDataOnReload = true } = options
  const start: QueryState<T> = { data: initial, key: null, error: null, loading: initialLoading }
  const state = persist !== undefined ? atom<QueryState<T>>(name, start, { persist }) : atom<QueryState<T>>(name, start)
  let latest = 0

  return {
    read: () => read(state),

    readFor: (key: string) => {
      const current = read(state)
      return current.key === key ? current : null
    },

    async run(fetcher: () => Promise<T>, runOptions: RunOptions = {}): Promise<QueryResult<T>> {
      const mine = ++latest
      const key = runOptions.key ?? null
      const prev = read(state)
      const sameKey = prev.key === key
      const nextData = keepDataOnReload && sameKey ? prev.data : initial
      set(state, { data: nextData, key, error: null, loading: true })
      try {
        const data = await fetcher()
        if (mine !== latest) return { ok: false, stale: true }
        set(state, { data, key, error: null, loading: false })
        return { ok: true, data }
      } catch (e) {
        if (mine !== latest) return { ok: false, stale: true }
        set(state, { data: initial, key, error: errorMessage(e), loading: false })
        return { ok: false, stale: false }
      }
    },

    markLoading() {
      const prev = read(state)
      set(state, { ...prev, error: null, loading: true })
    },

    reset(data?: T) {
      latest++
      set(state, { data: data ?? initial, key: null, error: null, loading: false })
    }
  }
}
