/** Preguntas al historial completo del tablero, que nombra las tarjetas con su identificador interno. */
import { z } from 'zod'
import type { Change } from './schemas.js'

const linkSchema = z.object({ connector: z.literal('kairo'), outside_id: z.string(), task_id: z.string() })

export type Internal = { taskId: string; projectId: string | null }

/** La tarjeta que tuvo por última vez el enlace con esa tarea de Kairo. */
export function internalCard(changes: Change[], outsideId: string): Internal | null {
  const links = new Map<string, Internal>()
  let found: Internal | null = null
  for (const change of changes) {
    if (change.entity !== 'outside') continue
    if (change.op === 'create') {
      const link = linkSchema.safeParse(change.new)
      if (!link.success) continue
      const card = { taskId: link.data.task_id, projectId: change.project_id ?? null }
      links.set(change.entity_id, card)
      if (link.data.outside_id === outsideId) found = card
    } else if (change.field === 'outside_id' && change.new === outsideId) {
      found = links.get(change.entity_id) ?? found
    }
  }
  return found
}

const last = (changes: Change[], entity: string, id: string | null) =>
  changes.findLast((change) => change.entity === entity && change.entity_id === id)

/** Margen entre los borrados y las altas de una restauración, que van en la misma transacción. */
const RESTORE_MS = 10_000

/**
 * `import --replace` también apunta como borrado lo que la copia no trae, y acto seguido crea sus
 * proyectos: eso no es un borrado de la persona.
 */
function deletedAt(changes: Change[], change: Change | undefined): number | null {
  if (change?.op !== 'delete') return null
  const next = changes.slice(changes.indexOf(change) + 1).find((each) => each.op !== 'delete')
  const restored =
    next?.entity === 'project' && next.op === 'create' && next.actor !== 'kairo' && next.at - change.at < RESTORE_MS
  return restored ? null : change.at
}

export const projectDeletedAt = (changes: Change[], card: Internal) =>
  deletedAt(changes, last(changes, 'project', card.projectId))

/**
 * Cuándo se borró la tarjeta o su proyecto, si fue lo último que les pasó. Restaurar el tablero o
 * estrenar uno no cuenta: ante la duda es `null`.
 */
export function confirmedDeletion(changes: Change[], card: Internal): number | null {
  return deletedAt(changes, last(changes, 'task', card.taskId)) ?? projectDeletedAt(changes, card)
}

const EDITS: Record<string, string[]> = {
  title: ['title'], notes: ['notes'], priority: ['priority'], due: ['due_date'], status: ['status'],
}

/** La última vez que alguien que no es Kairo cambió ese campo. */
export function editedAt(changes: Change[], card: Internal, field: string): number | null {
  const found = changes.findLast(
    (change) =>
      change.entity === 'task' &&
      change.entity_id === card.taskId &&
      change.actor !== 'kairo' &&
      ((change.op === 'set' && EDITS[field]?.includes(change.field ?? '') === true) ||
        (field === 'status' && (change.op === 'archive' || change.op === 'restore'))),
  )
  return found?.at ?? null
}
