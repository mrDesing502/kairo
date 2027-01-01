import { startOfDay, wallClock } from '../tasks/dates.js'
import { PAUSE_MINUTES, timeline, type FocusDay, type FocusPass } from './focus.js'
import type { Block } from './schedule.js'

/** Entre dos tics más separados que esto, el equipo estuvo suspendido o cerrado. */
export const MAX_GAP_MS = 120_000

export type FocusSpan = { block: string; start: string; end: string }

type Input = {
  /** El tic anterior. */
  since: Date
  now: Date
  /** Los del día de `now`, tal como los da `blocksFor`. */
  blocks: Block[]
  state: FocusDay
  passes: FocusPass[]
  /** Lo que se bloquea en este equipo. */
  targets: string[]
}

/**
 * Los tramos de enfoque real entre dos tics, cortados en el instante exacto en que empiezan o acaban un
 * bloque, un permiso o una pausa. Cualquier permiso descuenta, aunque sea de un solo destino.
 */
export function trackFocus({ since, now, blocks, state, passes, targets }: Input): FocusSpan[] {
  const to = now.getTime()
  if (to - since.getTime() > MAX_GAP_MS || state.dayOff || targets.length === 0) return []
  const day = wallClock(now).date
  const from = Math.max(since.getTime(), startOfDay(day))
  const { instant, blockAt, endedFrom } = timeline(day, blocks, state)

  const permits = passes.map(({ createdAt, fields }) => [Date.parse(createdAt), Date.parse(fields.until)] as const)
  if (state.pausedUntil !== null) {
    const until = Date.parse(state.pausedUntil)
    permits.push([until - PAUSE_MINUTES * 60_000, until])
  }
  const cuts = [
    from,
    to,
    ...blocks.flatMap((each) => [instant(each.start), instant(each.end)]),
    ...permits.flat(),
    ...(state.endedAt === null ? [] : [Date.parse(state.endedAt)]),
  ]
    .filter((ms) => ms >= from && ms <= to)
    .sort((a, b) => a - b)

  const spans: FocusSpan[] = []
  for (const [index, start] of cuts.entries()) {
    const end = cuts[index + 1]
    if (end === undefined || end === start) continue
    const block = blockAt(start)
    if (block?.kind !== 'enfoque' || !block.blocked) continue
    const ended = endedFrom(block)
    if ((ended !== null && start >= ended) || permits.some(([a, b]) => a <= start && start < b)) continue
    const span = { block: block.id, start: new Date(start).toISOString(), end: new Date(end).toISOString() }
    const last = spans.at(-1)
    if (last?.block === span.block && last.end === span.start) last.end = span.end
    else spans.push(span)
  }
  return spans
}
