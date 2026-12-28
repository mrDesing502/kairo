import { z } from 'zod'
import { createRecord, type AnyRec, type Rec } from '../record/record.js'
import type { Clock } from '../record/stamp.js'
import { startOfDay, wallClock } from '../tasks/dates.js'
import { DEVICES, type Device } from '../tasks/task.js'
import { patchRecord, type Writer } from './patch.js'
import { instantSchema, recordSchema } from './record.js'
import { DEFAULT_SCHEDULE, type Block, type ScheduleConfig } from './schedule.js'

export type FocusDay = {
  dayOff: boolean
  pausedUntil: string | null
  endedAt: string | null
  optionalAccepted: boolean
}

export const PAUSE_MINUTES = 15

/** `target: null` libera todos los destinos. */
export type FocusPassFields = { target: string | null; reason: string; until: string }
export type FocusPass = Rec<FocusPassFields>

export type FocusLogFields = { device: Device; block: string; start: string; end: string | null }
export type FocusLog = Rec<FocusLogFields>

const passFields = z.looseObject({ target: z.string().min(1).nullable(), reason: z.string(), until: instantSchema })
const logFields = z.looseObject({
  device: z.enum(DEVICES),
  block: z.string().min(1),
  start: instantSchema,
  end: instantSchema.nullable().default(null),
})

export const focusPassSchema: z.ZodType<FocusPass> = recordSchema('focus_pass', passFields)
export const focusLogSchema: z.ZodType<FocusLog> = recordSchema('focus_log', logFields)

type Meta = { id: string; createdAt: string; clock: Clock }

export function createFocusPass(fields: FocusPassFields, { id, createdAt, clock }: Meta): FocusPass {
  return focusPassSchema.parse(createRecord('focus_pass', id, passFields.parse(fields), clock, createdAt))
}

export function createFocusLog(fields: FocusLogFields, { id, createdAt, clock }: Meta): FocusLog {
  return focusLogSchema.parse(createRecord('focus_log', id, logFields.parse(fields), clock, createdAt))
}

export const focusDayId = (day: string) => `focus:${day}`

const flag = z.boolean().catch(false)
const moment = instantSchema.nullable().catch(null)
const focusDayFields = z.object({ dayOff: flag, pausedUntil: moment, endedAt: moment, optionalAccepted: flag })

export function readFocusDay(record: AnyRec | undefined): FocusDay {
  return focusDayFields.parse(record?.fields ?? {})
}

/** El registro a guardar, o `null` si nada cambia. */
export function editFocusDay(
  record: AnyRec | undefined,
  day: string,
  patch: Partial<FocusDay>,
  writer: Writer,
): AnyRec | null {
  return patchRecord(record, 'focus_day', focusDayId(day), readFocusDay(record), patch, writer)
}

const ALIASES: Readonly<Record<string, readonly string[]>> = {
  redes: ['instagram', 'facebook', 'tiktok', 'twitter', 'snapchat', 'reddit'],
  'redes sociales': ['instagram', 'facebook', 'tiktok', 'twitter', 'snapchat', 'reddit'],
  juegos: ['juegos', 'steam'],
}

/** Los destinos concretos que libera un permiso para `target`. */
export const targetsOf = (target: string): readonly string[] => ALIASES[target] ?? [target]

const groupOf = (block: Block) => block.id.split('/')[0]

/** Los bloques de un día puestos en el tiempo. */
export function timeline(day: string, blocks: Block[], state: FocusDay) {
  const midnight = startOfDay(day)
  // `HH:mm` como instante; vale también para `24:00`.
  const instant = (value: string) => midnight + (Number(value.slice(0, 2)) * 60 + Number(value.slice(3))) * 60_000
  const blockAt = (ms: number) => blocks.find((each) => instant(each.start) <= ms && ms < instant(each.end)) ?? null

  const endedAt = state.endedAt === null ? null : Date.parse(state.endedAt)
  const endedBlock = endedAt === null ? null : blockAt(endedAt)
  const ended = endedBlock && groupOf(endedBlock)
  /** Si «terminar» libera el bloque vigente en `ms`, y desde cuándo. */
  const endedFrom = (block: Block) => (groupOf(block) === ended ? endedAt : null)

  return { midnight, instant, blockAt, endedFrom }
}

export type FocusStatus = { blocked: boolean; targets: string[]; until: string | null; block: Block | null }

/** `blocks` son los del día de `now`, tal como los da `blocksFor`. */
export function focusAt(
  now: Date,
  blocks: Block[],
  state: FocusDay,
  passes: FocusPass[],
  device: Device,
  blockedTargets: ScheduleConfig['blockedTargets'] = DEFAULT_SCHEDULE.blockedTargets,
): FocusStatus {
  const { instant, blockAt, endedFrom } = timeline(wallClock(now).date, blocks, state)

  const targetsAt = (ms: number): string[] => {
    const block = blockAt(ms)
    if (!block?.blocked || state.dayOff || endedFrom(block) !== null) return []
    if (state.pausedUntil !== null && ms < Date.parse(state.pausedUntil)) return []
    const active = passes.filter(({ fields }) => ms < Date.parse(fields.until))
    if (active.some(({ fields }) => fields.target === null)) return []
    const free = new Set(active.flatMap(({ fields }) => targetsOf(fields.target ?? '')))
    return blockedTargets[device].filter((target) => !free.has(target))
  }

  const start = now.getTime()
  const targets = targetsAt(start)
  const changes = [
    ...blocks.flatMap((each) => [instant(each.start), instant(each.end)]),
    ...passes.map(({ fields }) => Date.parse(fields.until)),
    ...(state.pausedUntil === null ? [] : [Date.parse(state.pausedUntil)]),
  ]
  const next = changes
    .filter((ms) => ms > start && ms <= instant('24:00'))
    .sort((a, b) => a - b)
    .find((ms) => targetsAt(ms).join() !== targets.join())

  return {
    blocked: targets.length > 0,
    targets,
    until: next === undefined ? null : new Date(next).toISOString(),
    block: blockAt(start),
  }
}

/** Minutos de enfoque de un día: lo que se solapa entre equipos cuenta una sola vez. */
export function focusMinutes(logs: FocusLog[], day: string): number {
  const midnight = startOfDay(day)
  const spans = logs
    .flatMap(({ fields }) => (fields.end === null ? [] : [[Date.parse(fields.start), Date.parse(fields.end)] as const]))
    .map(([start, end]) => [Math.max(start, midnight), Math.min(end, midnight + 86_400_000)] as const)
    .filter(([start, end]) => start < end)
    .sort(([a], [b]) => a - b)

  let total = 0
  let covered = midnight
  for (const [start, end] of spans) {
    total += Math.max(0, end - Math.max(start, covered))
    covered = Math.max(covered, end)
  }
  return Math.floor(total / 60_000)
}
