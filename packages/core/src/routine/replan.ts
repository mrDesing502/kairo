import { z } from 'zod'
import { instantSchema } from '../focus/record.js'
import { wallClock } from '../tasks/dates.js'
import { isMine, isUrgent, rankTasks } from '../tasks/next.js'
import type { Task } from '../tasks/task.js'
import { nextMinute, openSlots, planDay, type DayPlan, type PlanInput } from './plan.js'

/** Lo que hace falta de retraso o de tiempo perdido para avisar. */
export const NOTICE_MINUTES = 10

const MINUTE = 60_000

const spanSchema = z.object({ from: instantSchema, to: instantSchema })
const planRefSchema = z.object({
  day: z.string(),
  pieces: z.array(z.object({ task: z.string(), start: instantSchema, end: instantSchema })),
  /** El enfoque que se podía usar. */
  slots: z.array(spanSchema),
  /** Lo que no cabía; `started`: cabía en parte. */
  leftover: z.array(z.object({ task: z.string(), started: z.boolean() })),
  /** Las urgentes que ya había. */
  urgent: z.array(z.string()),
  warned: z.object({
    late: z.array(z.string()),
    urgent: z.array(z.string()),
    /** El enfoque que quedaba al avisar de que había menos; `null` si no se ha avisado. */
    slots: z.array(spanSchema).nullable(),
  }),
})

export type PlanRef = z.infer<typeof planRefSchema>
type Span = z.infer<typeof spanSchema>

export type PlanChange = {
  task: Task
  kind: 'pasa' | 'termina' | 'entra' | 'entra_en_parte' | 'no_cabe' | 'ya_no_cabe' | 'ya_no_cabe_entera'
  /** La hora nueva de inicio, o de fin en `termina`. */
  at: string | null
}

export type Replan = {
  /** Motivos nuevos: atrasadas, minutos de enfoque perdidos y urgentes. */
  late: { task: Task; minutes: number }[]
  lost: number | null
  urgent: Task[]
  changes: PlanChange[]
  /** La referencia con estos motivos ya avisados: se guarda al mostrar el aviso. */
  ref: PlanRef
}

const usableSpans = (input: PlanInput, day: string): Span[] =>
  openSlots(input, day).usable.map(({ from, to }) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() }))

const urgentTasks = ({ tasks, device, order }: PlanInput, day: string) =>
  rankTasks(tasks, device, day, order).filter((task) => isUrgent(task, day))

/** La referencia de un reparto: `plan` es el de `planDay(input)`. */
export function createPlanRef(input: PlanInput, plan: DayPlan): PlanRef {
  const day = wallClock(input.now).date
  return {
    day,
    pieces: plan.pieces.map(({ task, start, end }) => ({ task: task.id, start, end })),
    slots: usableSpans(input, day),
    leftover: plan.leftover.map(({ task, started }) => ({ task: task.id, started })),
    urgent: urgentTasks(input, day).map((task) => task.id),
    warned: { late: [], urgent: [], slots: null },
  }
}

/** La referencia guardada, o `null` si está corrupta o es de otro día. */
export function readPlanRef(raw: string | null, day: string): PlanRef | null {
  if (raw === null) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  const parsed = planRefSchema.safeParse(value)
  return parsed.success && parsed.data.day === day ? parsed.data : null
}

const minutesFrom = (spans: Span[], from: number) =>
  spans.reduce((sum, span) => sum + Math.max(0, Date.parse(span.to) - Math.max(from, Date.parse(span.from))), 0) / MINUTE

function lateTasks(ref: PlanRef, { now, tasks, device }: PlanInput): Replan['late'] {
  const unfit = new Set(ref.leftover.map(({ task }) => task))
  return tasks.flatMap((task) => {
    if (!isMine(task, device) || unfit.has(task.id) || ref.warned.late.includes(task.id)) return []
    const ends = ref.pieces.filter((piece) => piece.task === task.id).map((piece) => Date.parse(piece.end))
    if (ends.length === 0) return []
    const minutes = Math.floor((now.getTime() - Math.max(...ends)) / MINUTE)
    return minutes >= NOTICE_MINUTES ? [{ task, minutes }] : []
  })
}

/** Los minutos perdidos, si son bastantes y no son los ya avisados. */
function lostMinutes(ref: PlanRef, now: Date, current: Span[]): number | null {
  const from = nextMinute(now.getTime())
  const left = minutesFrom(current, from)
  const lost = minutesFrom(ref.slots, from) - left
  if (lost < NOTICE_MINUTES) return null
  if (ref.warned.slots && minutesFrom(ref.warned.slots, from) - left < NOTICE_MINUTES) return null
  return lost
}

/** En qué difiere el reparto nuevo del que la referencia preveía desde ahora. */
function planChanges(ref: PlanRef, now: Date, plan: DayPlan): PlanChange[] {
  const from = nextMinute(now.getTime())
  const tasks = new Map([...plan.pieces, ...plan.leftover].map(({ task }) => [task.id, task]))
  return [...tasks.values()].flatMap((task): PlanChange[] => {
    const own = plan.pieces.filter((piece) => piece.task.id === task.id)
    const out = plan.leftover.some((each) => each.task.id === task.id)
    const before = ref.pieces.filter((piece) => piece.task === task.id)
    const wasOut = ref.leftover.find((each) => each.task === task.id)
    const change = (kind: PlanChange['kind'], at: string | null = null) => [{ task, kind, at }]
    const [first] = own

    if (before.length === 0 && !wasOut) {
      return first ? change(out ? 'entra_en_parte' : 'entra', first.start) : change('no_cabe')
    }
    if (!first) return before.length > 0 ? change('ya_no_cabe') : []
    if (out && !wasOut) return change('ya_no_cabe_entera')

    const ahead = before.find((piece) => Date.parse(piece.end) > now.getTime())
    const expected = ahead && Math.max(from, Date.parse(ahead.start))
    if (expected !== Date.parse(first.start)) return change('pasa', first.start)
    const end = own.at(-1)?.end ?? first.end
    return end !== before.at(-1)?.end ? change('termina', end) : []
  })
}

/**
 * Compara la referencia del día con lo que hay ahora. `null` si no hay un motivo nuevo para avisar
 * o si el reparto no cambia. Solo reglas fijas: no guarda ni cambia nada.
 */
export function replan(ref: PlanRef, input: PlanInput): Replan | null {
  const day = wallClock(input.now).date
  if (ref.day !== day) return null
  const current = usableSpans(input, day)
  const lost = lostMinutes(ref, input.now, current)
  // En día libre no se reparte: lo único que hay que decir es que se perdió el tiempo.
  const late = input.state.dayOff ? [] : lateTasks(ref, input)
  const known = new Set([...ref.urgent, ...ref.warned.urgent])
  const urgent = input.state.dayOff ? [] : urgentTasks(input, day).filter((task) => !known.has(task.id))
  if (late.length === 0 && lost === null && urgent.length === 0) return null

  const changes = planChanges(ref, input.now, planDay(input))
  if (changes.length === 0) return null
  const warned = {
    late: [...ref.warned.late, ...late.map(({ task }) => task.id)],
    urgent: [...ref.warned.urgent, ...urgent.map((task) => task.id)],
    slots: lost === null ? ref.warned.slots : current,
  }
  return { late, lost, urgent, changes, ref: { ...ref, warned } }
}
