import { MIN_STAMP, type Stamp } from '../record/stamp.js'
import { addDays, wallClock } from './dates.js'
import { taskSchema, type Repeat, type Task } from './task.js'

const LABELS: Record<Repeat['every'], string> = { dia: 'cada día', semana: 'cada semana', mes: 'cada mes' }

export const repeatLabel = ({ every }: Repeat): string => LABELS[every]

/** Lo que describe la tarea. Lo que le pasó (tablero, aviso pospuesto) y lo desconocido se quedan atrás. */
const COPIED = [
  'title', 'notes', 'project', 'priority', 'dueTime', 'estimateMinutes', 'assignee', 'source', 'remindBefore',
]

/** Solo depende del id anterior: dos equipos que completan la misma crean la misma siguiente. */
function followingId(id: string): string {
  const [, count, original] = /^rep:(\d+):(.*)$/s.exec(id) ?? []
  return `rep:${Number(count ?? 0) + 1}:${original ?? id}`
}

const weekday = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay()

function monthLength(day: string): number {
  const date = new Date(`${day.slice(0, 7)}-01T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + 1, 0)
  return date.getUTCDate()
}

/** El día `anchor` del mes de `day`, o el último si no llega. */
const inMonth = (day: string, anchor: number) =>
  `${day.slice(0, 8)}${String(Math.min(anchor, monthLength(day))).padStart(2, '0')}`

/** La primera fecha de la serie que no sea anterior a `from`. `base` marca el día de la semana o del mes. */
function firstFrom(repeat: Repeat, base: string, from: string): { dueOn: string; repeat: Repeat } {
  if (repeat.every === 'dia') return { dueOn: from, repeat }
  if (repeat.every === 'semana') return { dueOn: addDays(from, (weekday(base) - weekday(from) + 7) % 7), repeat }
  const said = Number(base.slice(8))
  // Si la base no es el ancla recortada, alguien movió la fecha: manda el día nuevo.
  const anchor = said === monthLength(base) && repeat.day > said ? repeat.day : said
  const near = inMonth(from, anchor)
  const dueOn = near >= from ? near : inMonth(addDays(inMonth(from, 1), monthLength(from)), anchor)
  return { dueOn, repeat: { every: 'mes', day: anchor } }
}

/**
 * La tarea que sigue a una completada que se repite. Sin reloj: lo copiado lleva su sello y lo nuevo el
 * mínimo, así completar tarde la anterior en otro equipo no reabre esta.
 */
export function nextOccurrence(completed: Task): Task | null {
  const { status, doneAt, repeat, dueOn, dueTime } = completed.fields
  if (status !== 'hecha' || doneAt === null || !repeat) return null

  const done = wallClock(new Date(doneAt))
  // Posterior a la que tenía y no anterior al día en que se hizo: atrasarse no acumula copias.
  const after = addDays(dueOn ?? done.date, 1)
  let from = dueOn !== null && done.date > after ? done.date : after
  if (from === done.date && dueTime !== null && dueTime <= done.time) from = addDays(from, 1)
  const following = firstFrom(repeat, dueOn ?? done.date, from)

  const values = completed.fields as Record<string, unknown>
  const stamps = completed.stamps as Record<string, Stamp>
  const stampOf = (key: string) => stamps[key] ?? MIN_STAMP
  const cells: [string, unknown, Stamp][] = [
    ...COPIED.filter((key) => values[key] !== undefined).map(
      (key): [string, unknown, Stamp] => [key, values[key], stampOf(key)],
    ),
    ['status', 'pendiente', MIN_STAMP],
    ['doneAt', null, MIN_STAMP],
    ['topOn', null, MIN_STAMP],
    ['dueOn', following.dueOn, stampOf('status')],
    ['repeat', following.repeat, stampOf('status')],
  ]
  // `null` si el id o la fecha ya no caben.
  return (
    taskSchema.safeParse({
      kind: 'task',
      id: followingId(completed.id),
      createdAt: doneAt,
      fields: Object.fromEntries(cells.map(([key, value]) => [key, value])),
      stamps: Object.fromEntries(cells.map(([key, , stamp]) => [key, stamp])),
    }).data ?? null
  )
}
