import { atom, read, Select, set } from 'orca'
import type { OpenIn } from '../protocol'

/**
 * Where Open shows a notebook. Kept in the plugin's own storage under `openIn`: the worker reads the same
 * key, so every path that opens a notebook (this panel, Reopen, the `.py` badge view) honours it.
 */
export const openIn = atom<OpenIn>('openIn', 'orca', { persist: 'storage' })

const OPTIONS = [
  { value: 'orca', label: 'Orca tab' },
  { value: 'system', label: 'System browser' }
]

/** The "Open in" choice, shared by the Notebooks and Running tabs. */
export function OpenInSelect(props: { labelHidden?: boolean } = {}) {
  return (
    <Select
      label="Open in"
      labelHidden={props.labelHidden ?? true}
      value={read(openIn)}
      options={OPTIONS}
      onChange={(value) => set(openIn, value === 'system' ? 'system' : 'orca')}
    />
  )
}
