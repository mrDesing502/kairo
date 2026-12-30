/** La traducción entre una tarea de Kairo y una tarjeta. Sin efectos. */
import { completeTask, editTask, reopenTask, type Clock, type Task, type TaskFields } from '@kairo/core'
import { z } from 'zod'
import type { Card, CardChange, CardPatch } from './schemas.js'

/** El proyecto de las tareas sueltas. */
export const INBOX = 'Bandeja'
const UNTITLED = '(sin título)'
const TITLE_MAX = 200

const sharedShape = {
  title: z.string(),
  notes: z.string(),
  project: z.string().nullable(),
  priority: z.literal([1, 2, 3]),
  due: z.string().nullable(),
  status: z.enum(['pendiente', 'en_curso', 'hecha', 'archivada']),
}
const sharedSchema = z.object(sharedShape)
const agreedSchema = z.object({ v: z.literal(1), ...sharedShape })

/** Lo que las dos partes tienen en común, en términos de Kairo. */
export type Shared = z.infer<typeof sharedSchema>
export type Agreement = z.infer<typeof agreedSchema>
export type Field = keyof Shared

const FIELDS = Object.keys(sharedShape) as Field[]

/** Sin lo que Postgres no puede guardar. */
const storable = (text: string) => text.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '')

export function cleanTitle(text: string): string {
  const line = storable(text).replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
  // El corte puede dejar la mitad de un par sustituto: `storable` la quita.
  return storable(line.slice(0, TITLE_MAX)).trim() || UNTITLED
}

export function projectName(name: string | null): string | null {
  const clean = storable(name ?? '').trim()
  return clean === '' || clean.toLowerCase() === INBOX.toLowerCase() ? null : clean
}

const FROM_PRIORITY = { urgent: 1, high: 1, medium: 2, none: 2, low: 3 } as const
export const CARD_PRIORITY = { 1: 'high', 2: 'medium', 3: 'low' } as const

export function fromCard(card: Card): Shared {
  // Hecha aunque esté archivada: archivar lo hecho es limpiar el tablero, no deshacerlo.
  const status =
    card.status === 'done' ? 'hecha' : card.archived ? 'archivada' : card.status === 'doing' ? 'en_curso' : 'pendiente'
  return {
    title: cleanTitle(card.title),
    notes: storable(card.notes),
    project: projectName(card.project),
    priority: FROM_PRIORITY[card.priority],
    due: card.due,
    status,
  }
}

export function fromTask({ fields }: Task): Shared {
  return {
    title: cleanTitle(fields.title),
    notes: storable(fields.notes),
    project: projectName(fields.project),
    priority: fields.priority,
    due: fields.dueOn,
    status: fields.status,
  }
}

/** `null` si falta o no se entiende: entonces no hay acuerdo. */
export function readAgreed(value: unknown): Agreement | null {
  const parsed = agreedSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** Cambiaron los dos lados a valores distintos. El proyecto nunca: solo va del tablero a Kairo. */
const conflicts = (field: Field, task: Shared, card: Shared, agreed: Shared | null) =>
  field !== 'project' &&
  task[field] !== card[field] &&
  (agreed === null || (task[field] !== agreed[field] && card[field] !== agreed[field]))

export const hasConflict = (task: Shared, card: Shared, agreed: Shared | null) =>
  FIELDS.some((field) => conflicts(field, task, card, agreed))

/** Comparación a tres bandas, campo por campo. */
export function merge(task: Shared, card: Shared, agreed: Shared | null, cardIsNewer: (field: Field) => boolean): Shared {
  const fromBoard = (field: Field) => {
    if (field === 'project') return agreed === null || card.project !== agreed.project
    if (conflicts(field, task, card, agreed)) return cardIsNewer(field)
    return agreed !== null && task[field] === agreed[field]
  }
  return sharedSchema.parse(
    Object.fromEntries(FIELDS.map((field) => [field, fromBoard(field) ? card[field] : task[field]])),
  )
}

/**
 * Lo que hay que hacerle a la tarjeta para que diga `target`, o `null`. Solo lo que cambia: `urgent`,
 * `backlog` o un título largo se quedan como estaban. El proyecto no se toca.
 */
export function cardChange(card: Card, target: Shared): CardChange | null {
  const current = fromCard(card)
  const patch: CardPatch = {}
  if (target.title !== current.title) patch.title = target.title
  if (target.notes !== current.notes) patch.notes = target.notes
  if (target.priority !== current.priority) patch.priority = CARD_PRIORITY[target.priority]
  if (target.due !== current.due) patch.due = target.due
  let restore = false
  let archive = false
  if (target.status !== current.status) {
    if (target.status === 'archivada') {
      // Archivada en `done` se leería como hecha.
      if (card.status === 'done') patch.status = 'todo'
      archive = !card.archived
    } else {
      restore = card.archived
      const status = target.status === 'hecha' ? 'done' : target.status === 'en_curso' ? 'doing' : 'todo'
      const same = status === 'todo' ? card.status === 'todo' || card.status === 'backlog' : card.status === status
      if (!same) patch.status = status
    }
  }
  const patched = Object.keys(patch).length > 0
  return patched || restore || archive ? { restore, archive, ...(patched ? { patch } : {}) } : null
}

/** La tarea diciendo `target`; la misma si ya lo dice. `doneAt` es cuándo se completó en el tablero. */
export function applyToTask(task: Task, target: Shared, clock: Clock, doneAt: string): Task {
  const current = fromTask(task)
  const patch: Partial<TaskFields> = {}
  if (target.title !== current.title) patch.title = target.title
  if (target.notes !== current.notes) patch.notes = target.notes
  if (target.project !== current.project) patch.project = target.project
  if (target.priority !== current.priority) patch.priority = target.priority
  if (target.due !== current.due) {
    patch.dueOn = target.due
    if (target.due === null) patch.dueTime = null
  }
  let next = editTask(task, patch, clock)
  if (target.status === current.status) return next
  if (target.status === 'hecha') return completeTask(next, clock, doneAt)
  if (current.status === 'hecha') next = reopenTask(next, clock)
  return editTask(next, { status: target.status }, clock)
}
