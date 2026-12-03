import {
  atom,
  Badge,
  Callout,
  Code,
  Collapsible,
  IconButton,
  plugin,
  read,
  Row,
  set,
  Skeleton,
  Stack,
  Text,
  type Tone
} from 'orca'
import type { CheckRow } from '../protocol'
import { createQuery, type QueryState } from './query'

const statusQuery = createQuery<CheckRow[]>('status.loaded', [], { initialLoading: true })
/** The env the checklist is for (the project's choice); null is the default env. */
const forEnv = atom<string | null>('status.env', null, { persist: 'memory' })
/** User toggle override for the checks collapsible; null auto-expands only when issues exist. */
const userOpen = atom<boolean | null>('status.open', null, { persist: 'memory' })

const TONE: Record<CheckRow['state'], Tone> = { ok: 'success', warn: 'warning', missing: 'danger' }

/**
 * Points the checklist at another env (null: the default one) and checks it, when that is a change.
 * `force` checks even for the same env: the skills row depends on the focused project, not only the env.
 */
export function setStatusEnv(envId: string | null, force = false): void {
  if (read(forEnv) === envId && !force) return
  set(forEnv, envId)
  void loadStatus()
}

export async function loadStatus(): Promise<void> {
  const envId = read(forEnv)
  await statusQuery.run(async () => (await plugin.request('status.get', envId === null ? {} : { envId })).rows)
}

function summaryOf(state: QueryState<CheckRow[]>): string {
  const rows = state.data
  if (state.loading && rows.length === 0) return 'Checking…'
  if (state.error !== null) return 'Check failed'
  const missing = rows.filter((r) => r.state === 'missing').length
  const warn = rows.filter((r) => r.state === 'warn').length
  if (missing === 0 && warn === 0 && rows.length > 0) return `${rows.length}/${rows.length} ok`
  const parts = [
    missing > 0 ? `${missing} missing` : '',
    warn > 0 ? `${warn} warning` : ''
  ].filter(Boolean)
  return parts.join(', ') || 'No checks'
}

/** The checklist, a section of the Envs tab; `envName` is the env it was run for. */
export function StatusSection({ envName }: { envName: string }) {
  const state = statusQuery.read()
  const rows = state.data
  const hasIssues = state.error !== null || rows.some((r) => r.state !== 'ok')
  const open = read(userOpen) ?? hasIssues
  return (
    <Collapsible
      title={`Checks for env "${envName}"`}
      description={summaryOf(state)}
      open={open}
      onChange={(next) => set(userOpen, next)}
    >
      <Stack gap="sm">
        <Row gap="sm" align="center" justify="between">
          <Text muted size="xs">
            Environment diagnostics
          </Text>
          <IconButton
            icon="refresh"
            label="Recheck"
            tooltip="Recheck"
            variant="ghost"
            size="sm"
            disabled={state.loading}
            onPress={() => void loadStatus()}
          />
        </Row>
        {state.error !== null ? <Callout tone="danger">{state.error}</Callout> : null}
        {state.loading && rows.length === 0 && state.error === null ? (
          <Skeleton shape="text" lines={3} label="Checking" />
        ) : null}
        {rows.map((row) => (
          <Stack gap="xs" key={row.id}>
            <Row gap="sm" align="center">
              <Badge tone={TONE[row.state]}>{row.state}</Badge>
              <Text weight="medium">{row.label}</Text>
              <Text muted size="xs" truncate>
                {row.detail}
              </Text>
            </Row>
            {row.fix !== undefined ? <Code block>{row.fix}</Code> : null}
          </Stack>
        ))}
      </Stack>
    </Collapsible>
  )
}
