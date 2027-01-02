import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

/** Una sola línea, sin controles y corta: aquí no debe caber el cuerpo de un correo. */
const line = (max: number) =>
  z.string().transform((value) =>
    Array.from(value.replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim()).slice(0, max).join(''),
  )

const entrySchema = z.object({
  at: z.iso.datetime(),
  orderId: line(100).nullable(),
  action: line(80),
  target: line(300),
  outcome: line(200),
})

export type HistoryEntry = z.infer<typeof entrySchema>

/** Solo se añade: no hay forma de editar ni borrar. */
export interface History {
  add(entry: HistoryEntry): void
  /** Lo más reciente primero. */
  list(limit: number): HistoryEntry[]
}

export function createHistory(db: DatabaseSync): History {
  // Sin subir la versión del esquema, como `outbox`.
  db.exec(`CREATE TABLE IF NOT EXISTS history (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, order_id TEXT,
    action TEXT NOT NULL, target TEXT NOT NULL, outcome TEXT NOT NULL
  )`)
  const insert = db.prepare('INSERT INTO history (at, order_id, action, target, outcome) VALUES (?, ?, ?, ?, ?)')
  const select = db.prepare(
    'SELECT at, order_id AS orderId, action, target, outcome FROM history ORDER BY seq DESC LIMIT ?',
  )
  return {
    add(entry) {
      const { at, orderId, action, target, outcome } = entrySchema.parse(entry)
      insert.run(at, orderId, action, target, outcome)
    },
    list(limit) {
      const count = z.int().min(0).max(1000).catch(0).parse(limit)
      return select.all(count).flatMap((row) => entrySchema.safeParse(row).data ?? [])
    },
  }
}
