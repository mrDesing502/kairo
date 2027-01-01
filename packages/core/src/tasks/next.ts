import type { Device, Task } from './task.js'
import { fold } from './text.js'

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
export const isOpen = (task: Task) => task.fields.status !== 'hecha' && task.fields.status !== 'archivada'

/** Vencida, vence hoy, prioridad del día y el resto. */
function urgency({ fields }: Task, today: string): number {
  if (fields.dueOn !== null && fields.dueOn < today) return 0
  if (fields.dueOn === today) return 1
  return fields.topOn === today ? 2 : 3
}

/** Abierta, y de este equipo o de cualquiera. */
export const isMine = (task: Task, device: Device) =>
  isOpen(task) && (task.fields.assignee === device || task.fields.assignee === 'cualquiera')

/** Prioridad 1 que no es para más adelante. */
export const isUrgent = ({ fields }: Task, today: string) =>
  fields.priority === 1 && (fields.dueOn === null || fields.dueOn <= today)

/**
 * Primero lo urgente; dentro de cada grupo, por fecha, prioridad y antigüedad. `order` (ids) es el
 * aceptado para hoy: manda sobre prioridad y antigüedad, nunca sobre lo urgente ni los grupos.
 */
export function rankTasks(tasks: Task[], device: Device, today: string, order: readonly string[] = []): Task[] {
  const places = new Map(order.map((id, index) => [id, index]))
  const place = (task: Task) => places.get(task.id) ?? order.length
  return tasks
    .filter((task) => isMine(task, device))
    .sort(
      (a, b) =>
        Number(isUrgent(b, today)) - Number(isUrgent(a, today)) ||
        urgency(a, today) - urgency(b, today) ||
        place(a) - place(b) ||
        a.fields.priority - b.fields.priority ||
        byText(a.createdAt, b.createdAt) ||
        byText(a.id, b.id),
    )
}

export function nextTask(tasks: Task[], device: Device, today: string, order?: readonly string[]): Task | null {
  return rankTasks(tasks, device, today, order)[0] ?? null
}

const STOP_WORDS = new Set(['el', 'la', 'los', 'las', 'un', 'una', 'de', 'del', 'al', 'para', 'con'])
const LABELLED = new Set(['plan', 'opcion', 'bloque', 'parte', 'fase', 'version', 'tipo', 'grupo', 'anexo', 'sala', 'modulo', 'piso'])
const AFTER_LABEL = new Set(['de', 'del', 'para', 'con', 'y'])

/** La «a» es preposición salvo cuando nombra algo («plan A», «anexo a»). */
function isLabel(all: string[], index: number): boolean {
  const next = all[index + 1]
  return next === undefined || AFTER_LABEL.has(next) || LABELLED.has(all[index - 1] ?? '')
}

function words(text: string): string[] {
  const all = fold(text.normalize('NFC'))
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '')
  return all.filter((word, index) => (word === 'a' ? isLabel(all, index) : !STOP_WORDS.has(word)))
}

/** Igual al título, seguido dentro del título o con todas sus palabras sueltas. */
function score(title: string[], query: string[]): number {
  if (!query.every((word) => title.includes(word))) return 0
  const phrase = ` ${query.join(' ')} `
  if (phrase === ` ${title.join(' ')} `) return 3
  return ` ${title.join(' ')} `.includes(phrase) ? 2 : 1
}

export function findTasks(tasks: Task[], query: string): Task[] {
  const wanted = words(query)
  if (wanted.length === 0) return []
  return tasks
    .filter(isOpen)
    .map((task) => {
      const title = words(task.fields.title)
      return { task, length: title.length, score: score(title, wanted) }
    })
    .filter((match) => match.score > 0)
    .sort((a, b) => b.score - a.score || a.length - b.length || byText(a.task.createdAt, b.task.createdAt) || byText(a.task.id, b.task.id))
    .map((match) => match.task)
}
