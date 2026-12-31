import { canonical } from '../record/canonical.js'
import type { AnyRec } from '../record/record.js'
import { maxStamp, mergeStored, recordKey, type Store } from './store.js'

type Row = { record: AnyRec; state: 'enviado' | 'pendiente' | 'apartado' }

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/** Almacén sin disco: para pruebas y como referencia del contrato. */
export function createMemoryStore(): Store {
  let rows = new Map<string, Row>()
  let unread = new Map<string, unknown>()
  let cursor = 0
  let server = 0
  // La hora con la que se juzga si un sello está adelantado.
  const now = () => Math.max(Date.now(), server)

  const merged = (current: AnyRec | undefined, incoming: AnyRec) =>
    copy(current ? mergeStored(current, incoming, now()) : incoming)

  const unchanged = (sent: AnyRec[], state: Row['state']) => {
    for (const record of sent) {
      const row = rows.get(recordKey(record))
      if (row?.state === 'pendiente' && canonical(row.record.stamps) === canonical(record.stamps)) row.state = state
    }
  }

  const where = (state: Row['state']) => [...rows.values()].filter((row) => row.state === state)

  return {
    async list(kind) {
      return copy([...rows.values()].filter((row) => row.record.kind === kind).map((row) => row.record))
    },
    async saveLocal(record) {
      const key = recordKey(record)
      rows.set(key, { record: merged(rows.get(key)?.record, record), state: 'pendiente' })
    },
    async applyRemote(records, next, unreadable = []) {
      // Se trabaja sobre copias: si algo falla a medias, no queda nada a medias.
      const nextRows = new Map(rows)
      const nextUnread = new Map(unread)
      for (const record of records) {
        const key = recordKey(record)
        const row = nextRows.get(key)
        nextRows.set(key, { record: merged(row?.record, record), state: row?.state ?? 'enviado' })
        nextUnread.delete(key)
      }
      for (const raw of unreadable) nextUnread.set(recordKey(raw), copy(raw))
      rows = nextRows
      unread = nextUnread
      cursor = Math.max(cursor, next)
    },
    async pending(limit) {
      return copy(where('pendiente').slice(0, limit).map((row) => row.record))
    },
    async markSent(sent) {
      unchanged(sent, 'enviado')
    },
    async setAside(records) {
      unchanged(records, 'apartado')
    },
    async aside() {
      return copy({ remote: [...unread.values()], local: where('apartado').map((row) => row.record) })
    },
    async cursor() {
      return cursor
    },
    async serverTime() {
      return server
    },
    async seeServerTime(ms) {
      server = Math.max(server, ms)
    },
    async lastStamp() {
      return maxStamp([...[...rows.values()].map((row) => row.record), ...unread.values()], now())
    },
  }
}
