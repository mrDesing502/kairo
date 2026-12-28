import { stampSchema, type Stamp } from '../record/stamp.js'
import type { AnyRec, Kind } from '../record/record.js'

export type Aside = {
  /** Lo remoto que esta versión no sabe leer, tal como llegó. */
  remote: unknown[]
  /** Lo local que no se puede enviar. Sigue en `list`. */
  local: AnyRec[]
}

export interface Store {
  list(kind: Kind): Promise<AnyRec[]>
  /** Fusiona con lo guardado y deja pendiente, en una transacción. */
  saveLocal(rec: AnyRec): Promise<void>
  /**
   * Fusiona, aparta y avanza el cursor, en una transacción. Un registro que se fusiona deja de estar apartado.
   * No toca la marca de pendiente de lo local.
   */
  applyRemote(recs: AnyRec[], cursor: number, unreadable?: unknown[]): Promise<void>
  pending(limit: number): Promise<AnyRec[]>
  /** Solo si los sellos no cambiaron. */
  markSent(sent: AnyRec[]): Promise<void>
  /** Saca de los pendientes sin borrar, solo si los sellos no cambiaron. */
  setAside(recs: AnyRec[]): Promise<void>
  aside(): Promise<Aside>
  cursor(): Promise<number>
  lastStamp(): Promise<Stamp | null>
}

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined

/** Identifica un registro, o algo que intenta serlo, sin caracteres que un disco pueda alterar. */
export function recordKey(value: unknown): string {
  const kind = field(value, 'kind')
  const id = field(value, 'id')
  return typeof kind === 'string' && typeof id === 'string' ? JSON.stringify([kind, id]) : JSON.stringify(value) ?? 'null'
}

/** Los sellos válidos que traiga, aunque el resto no se entienda. */
export function stampsOf(value: unknown): Stamp[] {
  const stamps = field(value, 'stamps')
  if (typeof stamps !== 'object' || stamps === null) return []
  return Object.values(stamps).filter((stamp): stamp is Stamp => stampSchema.safeParse(stamp).success)
}

export function maxStamp(values: Iterable<unknown>): Stamp | null {
  let max: Stamp | null = null
  for (const value of values) {
    for (const stamp of stampsOf(value)) if (max === null || stamp > max) max = stamp
  }
  return max
}
