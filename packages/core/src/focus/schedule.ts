import { z } from 'zod'
import type { AnyRec, Rec } from '../record/record.js'
import { startOfDay } from '../tasks/dates.js'
import type { Device } from '../tasks/task.js'
import type { FocusDay } from './focus.js'
import { patchRecord, type Writer } from './patch.js'
import { instantSchema, recordSchema } from './record.js'

export type Block = {
  id: string
  kind: 'plan' | 'enfoque' | 'pausa' | 'libre' | 'reunion' | 'cierre'
  /** `HH:mm` de Guatemala; `end` puede ser `24:00`. */
  start: string
  end: string
  blocked: boolean
  optional: boolean
}

export type ScheduleConfig = {
  weekday: Block[]
  weekend: Block[]
  pomodoro: { focus: number; rest: number }
  blockedTargets: Record<Device, string[]>
}

export type CalendarEventFields = {
  title: string
  startsAt: string
  endsAt: string
  allDay: boolean
  status: 'confirmado' | 'cancelado'
  /** Solo en los que llegaron de Google: son los únicos que su lectura puede retirar. */
  source?: string
}
export type CalendarEvent = Rec<CalendarEventFields>

export const calendarEventSchema: z.ZodType<CalendarEvent> = recordSchema(
  'event',
  z.looseObject({
    title: z.string(),
    startsAt: instantSchema,
    endsAt: instantSchema,
    allDay: z.boolean(),
    status: z.enum(['confirmado', 'cancelado']),
    source: z.string().optional(),
  }),
)

const block = (
  id: string,
  kind: Block['kind'],
  start: string,
  end: string,
  blocked = false,
  optional = false,
): Block => ({ id, kind, start, end, blocked, optional })

const COMMON = ['youtube', 'instagram', 'facebook', 'tiktok', 'twitter', 'snapchat', 'reddit']

export const DEFAULT_SCHEDULE: ScheduleConfig = {
  weekday: [
    block('plan', 'plan', '06:00', '06:30', true),
    block('enfoque-1', 'enfoque', '06:30', '08:20', true),
    block('desayuno', 'pausa', '08:20', '09:00'),
    block('enfoque-2', 'enfoque', '09:00', '10:50', true),
    block('descanso-1', 'pausa', '10:50', '11:20'),
    block('enfoque-3', 'enfoque', '11:20', '13:10', true),
    block('almuerzo', 'pausa', '13:10', '14:30'),
    block('enfoque-4', 'enfoque', '14:30', '16:20', true),
    block('descanso-2', 'pausa', '16:20', '17:00'),
    block('enfoque-5', 'enfoque', '17:00', '18:50', true, true),
    block('margen', 'libre', '18:50', '19:45'),
    block('cierre', 'cierre', '19:45', '20:00'),
  ],
  weekend: [
    block('plan', 'plan', '07:00', '07:30', true),
    block('enfoque-1', 'enfoque', '07:30', '09:20', true),
    block('desayuno', 'pausa', '09:20', '10:00'),
    block('enfoque-2', 'enfoque', '10:00', '11:50', true),
    block('descanso-1', 'libre', '11:50', '19:45'),
    block('cierre', 'cierre', '19:45', '20:00'),
  ],
  pomodoro: { focus: 50, rest: 10 },
  blockedTargets: {
    pc: [...COMMON, 'discord', 'telegram', 'steam', 'juegos'],
    mac: COMMON,
    telefono: [...COMMON, 'juegos'],
  },
}

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

const blockSchema = z
  .object({
    // Sin «/», que separa el grupo del trozo, ni «reunion», reservado para las reuniones.
    id: z.string().regex(/^(?!reunion)[^/]+$/),
    kind: z.enum(['plan', 'enfoque', 'pausa', 'libre', 'cierre']),
    start: time,
    end: z.union([time, z.literal('24:00')]),
    blocked: z.boolean(),
    optional: z.boolean(),
  })
  .refine(({ start, end }) => start < end)

const blockListSchema: z.ZodType<Block[]> = z
  .array(blockSchema)
  .refine((blocks) => blocks.every((each, index) => each.start >= (blocks[index - 1]?.end ?? '00:00')))
  .refine((blocks) => new Set(blocks.map((each) => each.id)).size === blocks.length)

/** Los límites descartan tanto lo imposible como lo absurdo. */
export const pomodoroSchema = z.object({ focus: z.int().min(15).max(120), rest: z.int().min(1).max(30) })

const targets = (fallback: string[]) => z.array(z.string().min(1).toLowerCase()).catch(fallback)
const { blockedTargets } = DEFAULT_SCHEDULE

// Cada campo inválido vuelve a su valor por defecto: una configuración rota no debe dejar nada bloqueado.
const configSchema = z.object({
  weekday: blockListSchema.catch(DEFAULT_SCHEDULE.weekday),
  weekend: blockListSchema.catch(DEFAULT_SCHEDULE.weekend),
  pomodoro: pomodoroSchema.catch(DEFAULT_SCHEDULE.pomodoro),
  blockedTargets: z
    .object({
      pc: targets(blockedTargets.pc),
      mac: targets(blockedTargets.mac),
      telefono: targets(blockedTargets.telefono),
    })
    .catch(blockedTargets),
})

export const SCHEDULE_ID = 'settings:horario'

export function readSchedule(record: AnyRec | undefined): ScheduleConfig {
  return configSchema.parse(record?.fields ?? {})
}

/** El registro a guardar, o `null` si nada cambia. */
export function editSchedule(record: AnyRec | undefined, patch: Partial<ScheduleConfig>, writer: Writer): AnyRec | null {
  return patchRecord(record, 'settings', SCHEDULE_ID, readSchedule(record), patch, writer)
}

/** Minutos desde la medianoche, `[inicio, fin)`. */
type Span = [number, number]

const toMinutes = (value: string) => Number(value.slice(0, 2)) * 60 + Number(value.slice(3))
const pad = (value: number) => String(value).padStart(2, '0')
const toTime = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`

const DAY_MINUTES = 24 * 60
const MIN_FOCUS_CUT = 25

/** Reuniones del día, recortadas a él y con las solapadas unidas. */
function meetings(day: string, events: CalendarEvent[]): Span[] {
  const midnight = startOfDay(day)
  const minute = (instant: string) => (Date.parse(instant) - midnight) / 60_000
  const spans = events
    .filter(({ fields }) => fields.status === 'confirmado' && !fields.allDay)
    .map(({ fields }): Span => [
      Math.max(0, Math.floor(minute(fields.startsAt))),
      Math.min(DAY_MINUTES, Math.ceil(minute(fields.endsAt))),
    ])
    .filter(([start, end]) => start < end)
    .sort(([a], [b]) => a - b)

  const joined: Span[] = []
  for (const [start, end] of spans) {
    const last = joined.at(-1)
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else joined.push([start, end])
  }
  return joined
}

/** Lo que queda de un bloque al quitarle las reuniones. */
function subtract([start, end]: Span, busy: Span[]): Span[] {
  const free: Span[] = []
  let cursor = start
  for (const [from, to] of busy) {
    if (to <= cursor || from >= end) continue
    if (from > cursor) free.push([cursor, from])
    cursor = to
  }
  if (cursor < end) free.push([cursor, end])
  return free
}

type Piece = { kind: Block['kind']; span: Span; blocked: boolean }

function pomodoros([start, end]: Span, blocked: boolean, { focus, rest }: ScheduleConfig['pomodoro']): Piece[] {
  const pieces: Piece[] = []
  let cursor = start
  while (cursor < end) {
    const last = pieces.at(-1)
    // Un resto tan corto como el descanso no da para otro enfoque: alarga la pausa.
    if (last && end - cursor <= rest) {
      if (last.kind === 'pausa') last.span[1] = end
      else pieces.push({ kind: 'pausa', span: [cursor, end], blocked })
      break
    }
    const kind = last?.kind === 'enfoque' ? 'pausa' : 'enfoque'
    const next = Math.min(end, cursor + (kind === 'enfoque' ? focus : rest))
    pieces.push({ kind, span: [cursor, next], blocked })
    cursor = next
  }
  return pieces
}

function expand(source: Block, busy: Span[], pomodoro: ScheduleConfig['pomodoro'], accepted: boolean): Block[] {
  const whole: Span = [toMinutes(source.start), toMinutes(source.end)]
  const free = subtract(whole, busy)
  const cut = !(free.length === 1 && free[0]?.[0] === whole[0] && free[0]?.[1] === whole[1])
  const blocked = source.blocked && (!source.optional || accepted)

  const pieces = free.flatMap((span): Piece[] => {
    if (source.kind !== 'enfoque') return [{ kind: source.kind, span, blocked }]
    if (cut && span[1] - span[0] < MIN_FOCUS_CUT) return [{ kind: 'libre', span, blocked: false }]
    return pomodoros(span, blocked, pomodoro)
  })
  const numbered = source.kind === 'enfoque' || pieces.length > 1
  return pieces.map(({ kind, span, blocked }, index) => ({
    id: numbered ? `${source.id}/${index + 1}` : source.id,
    kind,
    start: toTime(span[0]),
    end: toTime(span[1]),
    blocked,
    optional: source.optional,
  }))
}

const isWeekend = (day: string) => [0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay())

/** El horario de un día: el de la configuración, partido por las reuniones y en pomodoros. */
export function blocksFor(day: string, config: ScheduleConfig, events: CalendarEvent[], state: FocusDay): Block[] {
  const busy = meetings(day, events)
  const reunions = busy.map(([start, end], index) =>
    block(`reunion-${index + 1}`, 'reunion', toTime(start), toTime(end)),
  )
  if (state.dayOff) return reunions

  const source = isWeekend(day) ? config.weekend : config.weekday
  return [
    ...source.flatMap((each) => expand(each, busy, config.pomodoro, state.optionalAccepted)),
    ...reunions,
  ].sort((a, b) => (a.start < b.start ? -1 : 1))
}
