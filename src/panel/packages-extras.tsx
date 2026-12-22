import { Badge, Button, Callout, Collapsible, plugin, Row, Spinner, Stack, Text, type OrcaNode } from 'orca'
import type { CommandPlan, ExtraInfo } from '../protocol'
import { LONG_REQUEST_MS } from '../protocol'
import { isPlanPreparing } from './plan'
import { createQuery } from './query'

interface ExtrasData {
  /** The extras of `dist`, or null when it is not installed (or the lookup failed). */
  extras: ExtraInfo[] | null
  notInstalled: boolean
}

const EMPTY_EXTRAS: ExtrasData = { extras: null, notInstalled: false }
const EXTRA_TONE = { full: 'success', partial: 'warning', empty: 'neutral' } as const

const extrasQuery = createQuery<ExtrasData>('packages.extras', EMPTY_EXTRAS, { keepDataOnReload: false })
const extrasKey = (envId: string, dist: string) => `${envId}\0${dist}`

/** The optional extras of `dist` in `envId`. */
export async function loadExtras(envId: string, dist: string): Promise<void> {
  await extrasQuery.run(
    async () => {
      const r = await plugin.request('extras.list', { envId, dist }, { timeoutMs: LONG_REQUEST_MS })
      return { extras: 'extras' in r ? r.extras : null, notInstalled: 'error' in r }
    },
    { key: extrasKey(envId, dist) }
  )
}

/** The extras of the picked package (marimo by default) as chips; Add on the ones not fully installed. Called as a function so the keys stay on the chips and buttons. */
export function renderExtrasSection(
  envId: string,
  dist: string,
  hasPick: boolean,
  locked: boolean,
  error: OrcaNode,
  requestPlan: (ask: () => Promise<CommandPlan>) => void
) {
  const mine = extrasQuery.readFor(extrasKey(envId, dist))
  const extras = mine?.data.extras ?? null
  const plan = (extra: string) => requestPlan(() => plugin.request('extras.planAdd', { envId, dist, extra }))
  return (
    <Collapsible title="Extras" description={dist} defaultOpen={false}>
      <Stack gap="sm">
        {mine?.loading ?? true ? <Spinner label="Reading extras" /> : null}
        {!hasPick ? (
          <Text muted size="xs">
            Select a package in Installed to see its extras.
          </Text>
        ) : null}
        {mine?.error != null ? <Callout tone="danger">{mine.error}</Callout> : null}
        {mine?.data.notInstalled ? <Text muted size="xs">Install the package first to see its extras.</Text> : null}
        {extras !== null && extras.length === 0 ? <Text muted size="xs">{dist} has no extras.</Text> : null}
        {extras !== null && extras.length > 0 ? (
          <Row gap="sm" align="center" wrap>
            {extras.map((x) => (
              <Row key={x.name} gap="xs" align="center">
                <Badge key={`extra-${x.name}`} tone={EXTRA_TONE[x.state]}>
                  {`${x.name} ${x.installed}/${x.total}`}
                </Badge>
                {x.state !== 'full' ? (
                  <Button key={`add-extra-${x.name}`} variant="outline" size="sm" disabled={locked || isPlanPreparing()} onPress={() => plan(x.name)}>
                    Add
                  </Button>
                ) : null}
              </Row>
            ))}
          </Row>
        ) : null}
        {extras !== null && extras.length > 0 ? (
          <Text muted size="xs">
            Counts are approximate: environment markers are ignored.
          </Text>
        ) : null}
        {error}
      </Stack>
    </Collapsible>
  )
}
