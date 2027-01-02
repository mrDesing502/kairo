import {
  canonical,
  KINDS,
  maxStamp,
  mergeStored,
  newOrderSchema,
  recordKey,
  type AnyRec,
  type AsideOrder,
  type Outbox,
  type Store,
} from '@kairo/core'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { createHistory, type History } from './history.js'

const VERSION = 1

/**
 * Forma mínima de lo leído del disco. Es más laxa que el sobre de red a propósito:
 * un registro que no se puede enviar sigue siendo del usuario y debe seguir en la lista.
 */
const diskRecord = z.object({
  kind: z.enum(KINDS),
  id: z.string(),
  createdAt: z.string(),
  fields: z.record(z.string(), z.unknown()),
  stamps: z.record(z.string(), z.string()),
})

type State = 'enviado' | 'pendiente' | 'apartado'

export class AccountMismatchError extends Error {
  constructor() {
    super('Esta carpeta ya está ligada a otra cuenta. Usa otra carpeta con --datos para no mezclar las listas.')
    this.name = 'AccountMismatchError'
  }
}

/** Apuntes de este equipo que no se sincronizan. */
export interface LocalState {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
}

export interface SqliteStore extends Store {
  local: LocalState
  /** Órdenes por enviar, en el mismo archivo y por tanto ligadas a la misma cuenta. */
  outbox: Outbox
  /** Lo que Kairo ha hecho en este equipo. */
  history: History
  /** Liga la carpeta a la primera cuenta que entra; con cualquier otra lanza `AccountMismatchError`. */
  bindAccount(url: string, userId: string): void
  /** Filas que no se pueden leer. */
  damaged(): number
  close(): void
}

function parseJson(text: unknown): unknown {
  try {
    return JSON.parse(String(text))
  } catch {
    return undefined
  }
}

function decode(text: unknown): AnyRec | null {
  const parsed = diskRecord.safeParse(parseJson(text))
  return parsed.success ? parsed.data : null
}

export function createSqliteStore(path: string): SqliteStore {
  const db = new DatabaseSync(path)

  function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  let history: History
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL')
    transaction(() => {
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version)
      if (version > VERSION) throw new Error('Esta carpeta la creó una versión más nueva de Kairo. Actualiza la app.')
      if (version === VERSION) return
      db.exec(`
        CREATE TABLE records (key TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, state TEXT NOT NULL);
        CREATE TABLE unread (key TEXT PRIMARY KEY, json TEXT NOT NULL);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA user_version = ${VERSION};
      `)
    })
    // Tabla añadida sin subir la versión: las carpetas de antes siguen abriendo y ninguna app anterior la toca.
    db.exec('CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL, reason TEXT)')
    history = createHistory(db)
  } catch (error) {
    db.close()
    throw error
  }

  const select = db.prepare('SELECT json, state FROM records WHERE key = ?')
  const upsert = db.prepare(
    `INSERT INTO records (key, kind, json, state) VALUES (?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET json = excluded.json, state = excluded.state`,
  )
  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')

  const meta = (key: string): string | null => {
    const row = getMeta.get(key)
    return row ? String(row.value) : null
  }
  const readCursor = () => z.coerce.number().int().min(0).catch(0).parse(meta('cursor') ?? 0)
  const serverTime = () => z.coerce.number().int().min(0).catch(0).parse(meta('serverTime') ?? 0)
  // La hora con la que se juzga si un sello está adelantado.
  const now = () => Math.max(Date.now(), serverTime())
  const records = (rows: Record<string, unknown>[]): AnyRec[] =>
    rows.map((row) => decode(row.json)).filter((record) => record !== null)
  const unread = (): unknown[] =>
    db
      .prepare('SELECT json FROM unread ORDER BY rowid')
      .all()
      .map((row) => parseJson(row.json))
      .filter((raw) => raw !== undefined)
  const all = () => db.prepare('SELECT json FROM records ORDER BY rowid').all()

  function write(record: AnyRec, state: (current: State | undefined) => State) {
    const key = recordKey(record)
    const row = select.get(key)
    const current = row ? decode(row.json) : null
    const merged = current ? mergeStored(current, record, now()) : record
    upsert.run(key, record.kind, JSON.stringify(merged), state(row?.state as State | undefined))
  }

  function settle(sent: AnyRec[], state: State) {
    const update = db.prepare('UPDATE records SET state = ? WHERE key = ?')
    transaction(() => {
      for (const record of sent) {
        const key = recordKey(record)
        const row = select.get(key)
        const current = row?.state === 'pendiente' ? decode(row.json) : null
        if (current && canonical(current.stamps) === canonical(record.stamps)) update.run(state, key)
      }
    })
  }

  const readOrder = (json: unknown) => newOrderSchema.safeParse(parseJson(json))

  const outbox: Outbox = {
    async add(order) {
      db.prepare('INSERT INTO outbox (id, json) VALUES (?, ?) ON CONFLICT (id) DO NOTHING').run(order.id, JSON.stringify(order))
    },
    async pending() {
      const rows = db.prepare('SELECT json FROM outbox WHERE reason IS NULL ORDER BY rowid').all()
      return rows.flatMap((row) => readOrder(row.json).data ?? [])
    },
    async remove(id) {
      db.prepare('DELETE FROM outbox WHERE id = ?').run(id)
    },
    async setAside(id, reason) {
      db.prepare('UPDATE outbox SET reason = ? WHERE id = ?').run(reason, id)
    },
    // Incluye las filas dañadas: no se envían, pero tampoco desaparecen sin avisar.
    async aside() {
      const rows = db.prepare('SELECT id, json, reason FROM outbox ORDER BY rowid').all()
      return rows.flatMap((row): AsideOrder[] => {
        const order = readOrder(row.json).data
        if (order && row.reason === null) return []
        const reason = row.reason === null ? 'No se puede leer' : String(row.reason)
        return [{ id: String(row.id), request: order?.request ?? '(ilegible)', reason }]
      })
    },
  }

  // En la tabla `meta`, con prefijo: las carpetas de antes no necesitan migración.
  const local: LocalState = {
    async get(key) {
      return meta(`local:${key}`)
    },
    async set(key, value) {
      setMeta.run(`local:${key}`, value)
    },
  }

  return {
    local,
    outbox,
    history,
    async list(kind) {
      return records(db.prepare('SELECT json FROM records WHERE kind = ? ORDER BY rowid').all(kind))
    },
    async saveLocal(record) {
      transaction(() => write(record, () => 'pendiente'))
    },
    async applyRemote(incoming, cursor, unreadable = []) {
      transaction(() => {
        const forget = db.prepare('DELETE FROM unread WHERE key = ?')
        const keep = db.prepare('INSERT INTO unread (key, json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET json = excluded.json')
        for (const record of incoming) {
          write(record, (current) => current ?? 'enviado')
          forget.run(recordKey(record))
        }
        for (const raw of unreadable) keep.run(recordKey(raw), JSON.stringify(raw) ?? 'null')
        setMeta.run('cursor', String(Math.max(readCursor(), cursor)))
      })
    },
    async pending(limit) {
      // Las dañadas no cuentan para el límite: taparían a las demás.
      const rows = db.prepare(`SELECT json FROM records WHERE state = 'pendiente' ORDER BY rowid`).all()
      return records(rows).slice(0, limit)
    },
    async markSent(sent) {
      settle(sent, 'enviado')
    },
    async setAside(rejected) {
      settle(rejected, 'apartado')
    },
    async aside() {
      const local = records(db.prepare(`SELECT json FROM records WHERE state = 'apartado' ORDER BY rowid`).all())
      return { remote: unread(), local }
    },
    async cursor() {
      return readCursor()
    },
    async serverTime() {
      return serverTime()
    },
    async seeServerTime(ms) {
      transaction(() => void setMeta.run('serverTime', String(Math.max(serverTime(), ms))))
    },
    async lastStamp() {
      return maxStamp([...records(all()), ...unread()], now())
    },
    bindAccount(url, userId) {
      const account = JSON.stringify([new URL(url).origin, userId])
      transaction(() => {
        const bound = meta('account')
        if (bound === null) setMeta.run('account', account)
        else if (bound !== account) throw new AccountMismatchError()
      })
    },
    damaged() {
      const rows = all()
      return rows.length - records(rows).length
    },
    close() {
      db.close()
    },
  }
}
