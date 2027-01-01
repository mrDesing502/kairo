import { z } from 'zod'
import { PAUSE_MINUTES, timeline, type FocusDay, type FocusPass } from '../focus/focus.js'
import { MAX_GAP_MS } from '../focus/log.js'
import { instantSchema, recordSchema } from '../focus/record.js'
import type { Block } from '../focus/schedule.js'
import { createRecord, type Rec } from '../record/record.js'
import type { Clock } from '../record/stamp.js'
import { addDays, startOfDay, wallClock } from './dates.js'
import { DEVICES, type Device } from './task.js'

/** Un tramo trabajado en una tarea; el total es la suma de todos, de todos los equipos. */
export type TaskLogFields = { task: string; device: Device; start: string; end: string }
export type TaskLog = Rec<TaskLogFields>

const logFields = z.looseObject({
  task: z.string().min(1).max(200),
  device: z.enum(DEVICES),
  start: instantSchema,
  end: instantSchema,
})

export const taskLogSchema: z.ZodType<TaskLog> = recordSchema('task_log', logFields)

export function createTaskLog(
  fields: TaskLogFields,
  { id, createdAt, clock }: { id: string; createdAt: string; clock: Clock },
): TaskLog {
  return taskLogSchema.parse(createRecord('task_log', id, logFields.parse(fields), clock, createdAt))
}

/** Los bloques (como los da `blocksFor`) y el estado de un día. */
export type DayOf = (day: string) => { blocks: Block[]; state: FocusDay }

/** Cuándo no se cuenta en un día: descansos, reuniones, enfoque en pausa y permisos sin destino. */
function dayPlan(date: string, day: DayOf, passes: FocusPass[]) {
  const { blocks, state } = day(date)
  const { instant, blockAt } = timeline(date, blocks, state)
  const stops = passes
    .filter(({ fields }) => fields.target === null)
    .map(({ createdAt, fields }) => [Date.parse(createdAt), Date.parse(fields.until)] as const)
  if (state.pausedUntil !== null) {
    const until = Date.parse(state.pausedUntil)
    stops.push([until - PAUSE_MINUTES * 60_000, until])
  }
  const excluded = (ms: number) => {
    const kind = blockAt(ms)?.kind
    return kind === 'pausa' || kind === 'reunion' || stops.some(([from, to]) => from <= ms && ms < to)
  }
  const cuts = [...blocks.flatMap((each) => [instant(each.start), instant(each.end)]), ...stops.flat()]
  return { excluded, cuts }
}

type Input = {
  /** El tic anterior. */
  since: Date
  now: Date
  day: DayOf
  passes: FocusPass[]
}

export type TaskSpan = { start: string; end: string }

/** Como `trackFocus`: el tiempo entre dos tics, cortado donde se deja o se vuelve a contar. */
export function trackTask({ since, now, day, passes }: Input): TaskSpan[] {
  if (now.getTime() - since.getTime() > MAX_GAP_MS) return []
  const spans: TaskSpan[] = []
  for (const date of new Set([wallClock(since).date, wallClock(now).date])) {
    const from = Math.max(since.getTime(), startOfDay(date))
    const to = Math.min(now.getTime(), startOfDay(addDays(date, 1)))
    const { excluded, cuts } = dayPlan(date, day, passes)
    const points = [from, to, ...cuts].filter((ms) => ms >= from && ms <= to).sort((a, b) => a - b)
    for (const [index, start] of points.entries()) {
      const end = points[index + 1]
      if (end === undefined || end === start || excluded(start)) continue
      const span = { start: new Date(start).toISOString(), end: new Date(end).toISOString() }
      const last = spans.at(-1)
      if (last?.end === span.start) last.end = span.end
      else spans.push(span)
    }
  }
  return spans
}

/** Si ahora no se cuenta, desde cuándo sí; `null` si ya cuenta. */
export function countsFrom(now: Date, day: DayOf, passes: FocusPass[]): string | null {
  const today = wallClock(now).date
  const plans = new Map([today, addDays(today, 1)].map((date) => [date, dayPlan(date, day, passes)]))
  const excluded = (ms: number) => plans.get(wallClock(new Date(ms)).date)?.excluded(ms) ?? false
  if (!excluded(now.getTime())) return null
  const next = [...plans.values()]
    .flatMap(({ cuts }) => cuts)
    .filter((ms) => ms > now.getTime())
    .sort((a, b) => a - b)
    .find((ms) => !excluded(ms))
  return next === undefined ? null : new Date(next).toISOString()
}

/** Lo medido en una tarea, entero o solo lo que cae en `day`. */
export function taskMillis(logs: TaskLog[], task: string, day?: string): number {
  const from = day === undefined ? -Infinity : startOfDay(day)
  const to = day === undefined ? Infinity : startOfDay(addDays(day, 1))
  return logs
    .filter((log) => log.fields.task === task)
    .reduce((total, { fields }) => {
      const span = Math.min(Date.parse(fields.end), to) - Math.max(Date.parse(fields.start), from)
      return total + Math.max(0, span)
    }, 0)
}
