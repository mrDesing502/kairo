import { canonical } from '../record/canonical.js'
import { createRecord, editRecord, type AnyRec, type Kind } from '../record/record.js'
import type { Clock } from '../record/stamp.js'

export type Writer = { clock: Clock; createdAt: string }

/**
 * Para registros con id calculado, que dos equipos pueden crear sin conexión: solo se sella lo que difiere
 * de lo vigente, para que un valor por defecto no pise lo que puso el otro. `null` si nada cambia.
 */
export function patchRecord<F extends object>(
  record: AnyRec | undefined,
  kind: Kind,
  id: string,
  current: F,
  patch: Partial<F>,
  { clock, createdAt }: Writer,
): AnyRec | null {
  const now = current as Record<string, unknown>
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => value !== undefined && canonical(value) !== canonical(now[key])),
  )
  if (Object.keys(changed).length === 0) return null
  return record ? editRecord(record, changed, clock) : createRecord(kind, id, changed, clock, createdAt)
}
