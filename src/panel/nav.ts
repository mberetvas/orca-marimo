import { atom } from 'orca'

/** The selected tab, so a link in one tab (e.g. "Install missing") can switch to another. */
/** The tab values the panel has. A remembered value from an older panel (`status`) is not one. */
const TABS = ['notebooks', 'running', 'environment', 'packages']
export const validTab = (value: string): string => (TABS.includes(value) ? value : 'notebooks')

export const activeTab = atom<string>('panel.tab', 'notebooks', { persist: 'memory' })

/**
 * The notebook picked in the Notebooks tab (or just opened); the Packages tab scans it. Kept across
 * reloads, so the Packages tab comes back for the same notebook.
 */
export const selectedNotebook = atom<string | null>('notebooks.selected', null, { persist: 'plugin' })
