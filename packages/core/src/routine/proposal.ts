import { z } from 'zod'
import type { Clock } from '../record/stamp.js'
import { isOpen, rankTasks } from '../tasks/next.js'
import { createTask, type Device, type Task } from '../tasks/task.js'
import { taskMillis, type TaskLog } from '../tasks/time.js'
import { needed } from './plan.js'

export const PROPOSAL_MAX_TASKS = 30
export const PROPOSAL_MAX_DONE = 10

const MINUTE = 60_000
const DURATION = { min: 5, max: 480 }
const PART = { min: 10, max: 240 }
const PARTS = { min: 2, max: 6 }
const MAX_TITLE = 200

export type ProposedPart = { title: string; minutes: number }

/** Lo que responde Claude, todavía sin creer. Los números son posiciones desde 1 en la lista que se le mandó. */
export type ProposalAnswer = {
  durations: { task: number; minutes: number }[]
  splits: { task: number; parts: ProposedPart[] }[]
  order: number[]
}

export type ProposedChange =
  | { kind: 'duracion'; task: Task; minutes: number }
  | { kind: 'dividir'; task: Task; parts: ProposedPart[] }
  /** El orden efectivo, ya con las reglas aplicadas. */
  | { kind: 'orden'; tasks: Task[] }

type Context = {
  /** Las tareas mandadas, en el orden actual. */
  queue: Task[]
  logs: TaskLog[]
  device: Device
  day: string
  cleanTitle: (text: string) => string
}

const within = (value: number, { min, max }: { min: number; max: number }) =>
  Number.isInteger(value) && value >= min && value <= max

function cleanParts(parts: ProposedPart[], cleanTitle: Context['cleanTitle']): ProposedPart[] | null {
  if (parts.length < PARTS.min || parts.length > PARTS.max) return null
  const clean = parts.map(({ title, minutes }) => ({ title: cleanTitle(title), minutes }))
  // Con una parte mala se descarta la división entera: a medias perdería trabajo.
  const valid = clean.every(({ title, minutes }) => title !== '' && title.length <= MAX_TITLE && within(minutes, PART))
  return valid ? clean : null
}

/** Se queda solo con lo que cumple las reglas: lo demás se descarta sin confiar en el modelo. */
export function cleanProposal(answer: ProposalAnswer, { queue, logs, device, day, cleanTitle }: Context): ProposedChange[] {
  const splits = new Map<Task, ProposedPart[]>()
  for (const { task: number, parts } of answer.splits) {
    const task = queue[number - 1]
    if (!task || splits.has(task) || task.fields.repeat || taskMillis(logs, task.id) > 0) continue
    const clean = cleanParts(parts, cleanTitle)
    if (clean) splits.set(task, clean)
  }

  const durations = new Map<Task, number>()
  for (const { task: number, minutes } of answer.durations) {
    const task = queue[number - 1]
    if (!task || durations.has(task) || !within(minutes, DURATION)) continue
    const { basis } = needed(task, logs)
    if (basis === 'estimada') continue
    if (basis === 'excedida' && minutes <= Math.floor(taskMillis(logs, task.id) / MINUTE)) continue
    durations.set(task, minutes)
  }

  const changes: ProposedChange[] = queue.flatMap((task): ProposedChange[] => {
    const parts = splits.get(task)
    if (parts) return [{ kind: 'dividir', task, parts }]
    const minutes = durations.get(task)
    return minutes === undefined ? [] : [{ kind: 'duracion', task, minutes }]
  })

  const picked = new Set(answer.order.flatMap((number) => queue[number - 1]?.id ?? []))
  const wanted = [...picked, ...queue.map(({ id }) => id).filter((id) => !picked.has(id))]
  const ordered = rankTasks(queue, device, day, wanted)
  if (ordered.some((task, index) => task !== queue[index])) changes.push({ kind: 'orden', tasks: ordered })
  return changes
}

/**
 * La respuesta a la propuesta: los números aceptados (desde 1), `descartar`, `fuera` de rango
 * o `null` si la línea es otra cosa.
 */
export function readChoice(line: string, count: number): number[] | 'descartar' | 'fuera' | null {
  const text = line.trim().toLowerCase().replace(/[.!]$/, '')
  if (/^(s|si|sí)$/.test(text)) return Array.from({ length: count }, (_, index) => index + 1)
  if (/^(n|no)$/.test(text)) return 'descartar'
  if (!/^\d+(?:(?:\s*,\s*|\s+y\s+|\s+)\d+)*$/.test(text)) return null
  const numbers = [...new Set(text.match(/\d+/g)?.map(Number))].sort((a, b) => a - b)
  return numbers.every((number) => number >= 1 && number <= count) ? numbers : 'fuera'
}

/** Si la tarea sigue como cuando se propuso el cambio, en lo que a ese cambio le importa. */
export function stillApplies(
  change: Exclude<ProposedChange, { kind: 'orden' }>,
  current: Task | undefined,
  logs: TaskLog[],
): boolean {
  if (!current || !isOpen(current)) return false
  const before = change.task.fields
  const now = current.fields
  if (now.title !== before.title || now.estimateMinutes !== before.estimateMinutes) return false
  if (JSON.stringify(now.repeat ?? null) !== JSON.stringify(before.repeat ?? null)) return false
  const spent = taskMillis(logs, current.id)
  if (change.kind === 'dividir') return spent === 0
  return change.minutes > Math.floor(spent / MINUTE)
}

/**
 * Las partes de una tarea. Nacen un milisegundo una tras otra desde la original: ocupan su lugar y
 * salen en orden. Solo la última lleva la hora, para no avisar varias veces.
 */
export function splitTask(
  original: Task,
  parts: ProposedPart[],
  { clock, newId }: { clock: Clock; newId: () => string },
): Task[] {
  const { notes, project, priority, dueOn, dueTime, remindBefore, topOn, assignee, source } = original.fields
  const start = Date.parse(original.createdAt)
  return parts.map(({ title, minutes }, index) => {
    const last = index === parts.length - 1
    // Una hora sin fecha puede llegar de la fusión: no sirve para crear.
    const timed = last && dueOn !== null
    return createTask(
      {
        title,
        estimateMinutes: minutes,
        notes: index === 0 ? notes : '',
        project,
        priority,
        dueOn,
        dueTime: timed ? dueTime : null,
        remindBefore: timed ? remindBefore : undefined,
        topOn,
        assignee,
        source,
      },
      { id: newId(), createdAt: new Date(start + index).toISOString(), clock },
    )
  })
}

const orderSchema = z.object({ day: z.string(), ids: z.array(z.string()) })

/** El orden aceptado para `day`; corrupto o de otro día es como no tener ninguno. */
export function readPlanOrder(raw: string | null, day: string): string[] {
  if (raw === null) return []
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return []
  }
  const parsed = orderSchema.safeParse(value)
  return parsed.success && parsed.data.day === day ? parsed.data.ids : []
}
