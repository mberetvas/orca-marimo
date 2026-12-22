/**
 * Import names that differ from their PyPI package. PyPI has no import-to-package lookup, so this
 * short table only seeds the editable guess; the user confirms every name before it is installed.
 */
export const IMPORT_ALIASES: Record<string, string> = {
  cv2: 'opencv-python',
  sklearn: 'scikit-learn',
  PIL: 'pillow',
  yaml: 'PyYAML',
  'google.cloud.bigquery': 'google-cloud-bigquery'
}

/** Azure services that sit under a group (`azure.storage.blob`, `azure.ai.ml`): their package names take three parts. */
const AZURE_GROUPS = new Set(['ai', 'data', 'keyvault', 'monitor', 'search', 'storage'])

const hyphenate = (part: string) => part.replaceAll('_', '-')

/** A generated client's API version (`_v1`, `_v1beta1`, `_v1p1beta1`): part of the module name, not of the package's. */
const API_VERSION = /(?<=.)_v\d+(p\d+)?((alpha|beta)\d*)?$/

/**
 * The package to install for an import: the table's longest dotted prefix, else the naming rule of
 * a namespace (`google.cloud.<x>` is `google-cloud-<x>`, `azure.<x>` is `azure-<x>`), else the
 * top-level name. A bare namespace, or a `google.<x>` that is not `google.cloud`, has no guess:
 * `google` on PyPI is an unrelated scraper.
 */
export function guessPackage(module: string): string | undefined {
  const parts = module.split('.')
  for (let n = parts.length; n > 0; n--) {
    const alias = Object.hasOwn(IMPORT_ALIASES, parts.slice(0, n).join('.'))
      ? IMPORT_ALIASES[parts.slice(0, n).join('.')]
      : undefined
    if (alias !== undefined) return alias
  }
  if (parts[0] === 'google') {
    if (parts[1] !== 'cloud' || parts.length < 3) return undefined
    return `google-cloud-${hyphenate(parts[2].replace(API_VERSION, ''))}`
  }
  if (parts[0] === 'azure') {
    if (parts.length < 2) return undefined
    if (parts[1] === 'mgmt') return parts.length > 2 ? `azure-mgmt-${hyphenate(parts[2])}` : undefined
    if (!AZURE_GROUPS.has(parts[1])) return `azure-${hyphenate(parts[1])}`
    // A group such as `azure.storage` is itself a namespace: only `azure.storage.<x>` names a package.
    return parts.length > 2 ? `azure-${hyphenate(parts[1])}-${hyphenate(parts[2])}` : undefined
  }
  return parts[0]
}

/** Why a namespace import has no guessed package; undefined when it has one. */
export function namespaceHint(module: string): string | undefined {
  if (guessPackage(module) !== undefined) return undefined
  const stems: Record<string, string> = {
    google: 'google-cloud',
    'google.cloud': 'google-cloud',
    azure: 'azure',
    'azure.mgmt': 'azure-mgmt'
  }
  const parts = module.split('.')
  const azureGroup = parts.length === 2 && parts[0] === 'azure' && AZURE_GROUPS.has(parts[1])
  const stem =
    stems[module] ??
    (azureGroup ? `azure-${hyphenate(parts[1])}` : module.startsWith('google.') ? 'google' : undefined)
  return stem === undefined ? undefined : `Namespace package: install the specific ${stem}-… package`
}
