import { timeline, type FocusDay } from '../focus/focus.js'
import type { Block } from '../focus/schedule.js'
import { wallClock } from '../tasks/dates.js'
import { rankTasks } from '../tasks/next.js'
import type { Device, Task } from '../tasks/task.js'
import { taskMillis, type TaskLog } from '../tasks/time.js'
import { dueInstant } from './reminders.js'

/** Lo que se reserva para una tarea sin duración, o que ya gastó la suya. */
export const DEFAULT_MINUTES = 50
/** Un trozo más corto no da para avanzar, salvo que con él se termine la tarea. */
export const MIN_PIECE = 10

const MINUTE = 60_000

/** `excedida`: ya se trabajó todo lo estimado y sigue abierta. */
export type PlanBasis = 'estimada' | 'sin_estimar' | 'excedida'

export type PlanPiece = {
  task: Task
  block: string
  start: string
  end: string
  part: number
  parts: number
  basis: PlanBasis
  /** Termina después de la hora límite de la tarea. */
  late: boolean
}

export type PlanLeftover = { task: Task; minutes: number; basis: PlanBasis; started: boolean }

export type DayPlan = {
  pieces: PlanPiece[]
  /** Lo que no cabe, entero o en parte, con los minutos que faltan. */
  leftover: PlanLeftover[]
  /** Minutos de enfoque que quedan hoy, sin el bloque opcional si no se aceptó. */
  available: number
  free: number
  /** Minutos que daría el bloque opcional sin aceptar. */
  optional: number
}

export type PlanInput = {
  now: Date
  tasks: Task[]
  device: Device
  /** Los de hoy, como los da `blocksFor`. */
  blocks: Block[]
  state: FocusDay
  logs: TaskLog[]
  /** El orden aceptado para hoy. */
  order?: readonly string[]
}

export type Slot = { block: string; from: number; to: number }

const minutesIn = (slots: Slot[]) => slots.reduce((sum, { from, to }) => sum + (to - from) / MINUTE, 0)

/** El primer minuto entero desde `ms`: ahí puede empezar un trozo. */
export const nextMinute = (ms: number) => Math.ceil(ms / MINUTE) * MINUTE

/** Los pomodoros que quedan desde `now`; los descansos y las reuniones no se tocan. */
export function openSlots({ now, blocks, state }: PlanInput, day: string): { usable: Slot[]; optional: Slot[] } {
  const { instant, endedFrom } = timeline(day, blocks, state)
  const resume = Math.max(now.getTime(), state.pausedUntil === null ? 0 : Date.parse(state.pausedUntil))
  const earliest = nextMinute(resume)
  const usable: Slot[] = []
  const optional: Slot[] = []
  for (const block of blocks) {
    if (block.kind !== 'enfoque' || endedFrom(block) !== null) continue
    const slot = { block: block.id, from: Math.max(earliest, instant(block.start)), to: instant(block.end) }
    if (slot.from >= slot.to) continue
    if (block.optional && !state.optionalAccepted) optional.push(slot)
    else usable.push(slot)
  }
  return { usable, optional }
}

export function needed(task: Task, logs: TaskLog[]): { minutes: number; basis: PlanBasis } {
  const estimate = task.fields.estimateMinutes
  if (estimate === null) return { minutes: DEFAULT_MINUTES, basis: 'sin_estimar' }
  const left = estimate - Math.floor(taskMillis(logs, task.id) / MINUTE)
  return left > 0 ? { minutes: left, basis: 'estimada' } : { minutes: DEFAULT_MINUTES, basis: 'excedida' }
}

/** Las que se reparten hoy, en orden. La próxima vez de una que se repite no se adelanta. */
export const planQueue = (tasks: Task[], device: Device, day: string, order?: readonly string[]): Task[] =>
  rankTasks(tasks, device, day, order).filter(
    ({ fields }) => !(fields.repeat && fields.dueOn !== null && fields.dueOn > day),
  )

/**
 * Reparte las tareas abiertas de este equipo en los pomodoros que quedan hoy, en el orden de `rankTasks`.
 * Solo reglas fijas: con los mismos datos sale siempre lo mismo. No guarda ni cambia nada.
 */
export function planDay(input: PlanInput): DayPlan {
  const { now, tasks, device, logs } = input
  const day = wallClock(now).date
  const { usable, optional } = openSlots(input, day)
  const pieces: PlanPiece[] = []
  const leftover: PlanLeftover[] = []
  const queue = usable.map((slot) => ({ ...slot }))
  let used = 0

  for (const task of planQueue(tasks, device, day, input.order)) {
    const { minutes, basis } = needed(task, logs)
    const due = dueInstant(task.fields)
    const own: PlanPiece[] = []
    let left = minutes
    while (left > 0) {
      const slot = queue[0]
      if (!slot) break
      const room = (slot.to - slot.from) / MINUTE
      if (room < Math.min(left, MIN_PIECE)) {
        queue.shift()
        continue
      }
      const take = Math.min(left, room)
      const end = slot.from + take * MINUTE
      own.push({
        task,
        block: slot.block,
        start: new Date(slot.from).toISOString(),
        end: new Date(end).toISOString(),
        part: own.length + 1,
        parts: 0,
        basis,
        late: due !== null && end > due,
      })
      slot.from = end
      left -= take
      used += take
    }
    pieces.push(...own.map((piece) => ({ ...piece, parts: own.length })))
    if (left > 0) leftover.push({ task, minutes: left, basis, started: own.length > 0 })
  }

  const available = minutesIn(usable)
  return { pieces, leftover, available, free: available - used, optional: minutesIn(optional) }
}
