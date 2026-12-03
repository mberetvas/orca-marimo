/** `/Users/me/p/a.py` -> `a.py`. */
export const baseName = (p: string): string => p.slice(p.lastIndexOf('/') + 1)

/** `/Users/me/p/sub/a.py` -> `sub/a.py`. */
export const shortPath = (p: string): string => p.split('/').slice(-2).join('/')
