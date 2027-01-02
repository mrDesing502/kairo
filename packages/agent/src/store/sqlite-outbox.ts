import { newOrderSchema, type AsideOrder, type NewOrder, type Outbox } from '@kairo/core'
import type { DatabaseSync } from 'node:sqlite'
import { parseJson } from './parse-json.js'

const readOrder = (json: unknown) => newOrderSchema.safeParse(parseJson(json))

/** La bandeja en la tabla `outbox`, que crea `SqliteStore` al abrir. */
export class SqliteOutbox implements Outbox {
  constructor(private readonly db: DatabaseSync) {}

  async add(order: NewOrder): Promise<void> {
    this.db.prepare('INSERT INTO outbox (id, json) VALUES (?, ?) ON CONFLICT (id) DO NOTHING').run(order.id, JSON.stringify(order))
  }

  async pending(): Promise<NewOrder[]> {
    const rows = this.db.prepare('SELECT json FROM outbox WHERE reason IS NULL ORDER BY rowid').all()
    return rows.flatMap((row) => readOrder(row.json).data ?? [])
  }

  async remove(id: string): Promise<void> {
    this.db.prepare('DELETE FROM outbox WHERE id = ?').run(id)
  }

  async setAside(id: string, reason: string): Promise<void> {
    this.db.prepare('UPDATE outbox SET reason = ? WHERE id = ?').run(reason, id)
  }

  // Incluye las filas dañadas: no se envían, pero tampoco desaparecen sin avisar.
  async aside(): Promise<AsideOrder[]> {
    const rows = this.db.prepare('SELECT id, json, reason FROM outbox ORDER BY rowid').all()
    return rows.flatMap((row): AsideOrder[] => {
      const order = readOrder(row.json).data
      if (order && row.reason === null) return []
      const reason = row.reason === null ? 'No se puede leer' : String(row.reason)
      return [{ id: String(row.id), request: order?.request ?? '(ilegible)', reason }]
    })
  }
}
