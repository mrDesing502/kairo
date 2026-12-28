import { z } from 'zod'
import type { FocusPass } from '../focus/focus.js'
import { instantSchema } from '../focus/record.js'
import type { CalendarEvent } from '../focus/schedule.js'
import type { AnyRec } from '../record/record.js'
import { startOfDay, wallClock } from '../tasks/dates.js'
import { isOpen, rankTasks } from '../tasks/next.js'
import type { Device, Task } from '../tasks/task.js'

/** Resumen de correos, en los campos de un registro `digest`. Lo llena el equipo que lee los correos. */
export const digestSchema = z.object({
  createdAt: instantSchema,
  lines: z.array(z.string()),
  suggestions: z.array(z.object({ title: z.string(), ref: z.string() })),
  mode: z.enum(['claude', 'simple']),
})
export type Digest = z.infer<typeof digestSchema>

export function readDigest(records: AnyRec[]): Digest | null {
  const digests = records.flatMap((record) => digestSchema.safeParse(record.fields).data ?? [])
  return digests.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)).at(-1) ?? null
}

export type Briefing = { greeting: string; summary: string[]; proposals: Task[]; warnings: string[] }

const MAX_PROPOSALS = 3

export function greetingFor(now: Date, first: boolean): string {
  const hour = Number(wallClock(now).time.slice(0, 2))
  const salute = hour >= 5 && hour < 12 ? 'Buenos días' : hour >= 12 && hour < 19 ? 'Buenas tardes' : 'Buenas noches'
  if (!first) return `${salute}, señor.`
  return `${salute}, señor. Estoy ingresando a su agenda para ver qué tenemos que hacer el día de hoy`
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function pendingLine(tasks: Task[], today: string): string {
  const open = tasks.filter(isOpen)
  if (open.length === 0) return 'No tiene tareas pendientes.'
  const overdue = open.filter(({ fields }) => fields.dueOn !== null && fields.dueOn < today).length
  const due = open.filter(({ fields }) => fields.dueOn === today).length
  const details = [
    ...(overdue > 0 ? [count(overdue, 'vencida', 'vencidas')] : []),
    ...(due > 0 ? [`${due} para hoy`] : []),
  ]
  const suffix = details.length > 0 ? ` (${details.join(', ')})` : ''
  return `Tiene ${count(open.length, 'tarea pendiente', 'tareas pendientes')}${suffix}.`
}

function meetingLines(events: CalendarEvent[], today: string): string[] {
  const start = startOfDay(today)
  const meetings = events
    .filter(({ fields }) => fields.status === 'confirmado')
    .filter(({ fields }) => Date.parse(fields.startsAt) < start + 86_400_000 && Date.parse(fields.endsAt) > start)
    .sort((a, b) => Date.parse(a.fields.startsAt) - Date.parse(b.fields.startsAt))
    .map(({ fields }) => `  ${fields.allDay ? 'todo el día' : wallClock(new Date(fields.startsAt)).time} ${fields.title}`)
  return meetings.length > 0 ? ['Reuniones de hoy:', ...meetings] : []
}

function digestLines(digest: Digest | null): string[] {
  if (!digest || digest.lines.length === 0) return []
  const { date, time } = wallClock(new Date(digest.createdAt))
  return [`Correos (resumen del ${date} a las ${time}):`, ...digest.lines.map((line) => `  ${line}`)]
}

type BriefingInput = {
  now: Date
  /** Si toca el saludo completo. */
  first: boolean
  /** Solo se propone lo que se puede hacer aquí. */
  device: Device
  tasks: Task[]
  events: CalendarEvent[]
  digest: Digest | null
  warnings: string[]
}

export function buildBriefing({ now, first, device, tasks, events, digest, warnings }: BriefingInput): Briefing {
  const today = wallClock(now).date
  return {
    greeting: greetingFor(now, first),
    summary: [pendingLine(tasks, today), ...meetingLines(events, today), ...digestLines(digest)],
    proposals: rankTasks(tasks, device, today).slice(0, MAX_PROPOSALS),
    warnings,
  }
}

export type Closing = {
  done: Task[]
  pending: Task[]
  /** Lo abierto que era para este día. */
  movedToTomorrow: Task[]
  focusMinutes: number
  passes: FocusPass[]
}

type ClosingInput = { day: string; tasks: Task[]; focusMinutes: number; passes: FocusPass[] }

export function buildClosing({ day, tasks, focusMinutes, passes }: ClosingInput): Closing {
  const onDay = (instant: string) => wallClock(new Date(instant)).date === day
  const pending = tasks.filter(isOpen)
  return {
    done: tasks.filter(({ fields }) => fields.status === 'hecha' && fields.doneAt !== null && onDay(fields.doneAt)),
    pending,
    movedToTomorrow: pending.filter(({ fields }) => fields.topOn === day || fields.dueOn === day),
    focusMinutes,
    passes: passes.filter((pass) => onDay(pass.createdAt)),
  }
}
