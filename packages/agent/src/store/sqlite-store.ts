import {
  canonical,
  KINDS,
  maxStamp,
  mergeStored,
  recordKey,
  type AnyRec,
  type Aside,
  type Kind,
  type Outbox,
  type Stamp,
  type Store,
} from '@kairo/core'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { z } from 'zod'
import { createHistory, type History } from './history.js'
import { parseJson } from './parse-json.js'
import { SqliteOutbox } from './sqlite-outbox.js'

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

function decode(text: unknown): AnyRec | null {
  const parsed = diskRecord.safeParse(parseJson(text))
  return parsed.success ? parsed.data : null
}

const records = (rows: Record<string, unknown>[]): AnyRec[] =>
  rows.map((row) => decode(row.json)).filter((record) => record !== null)

// En la tabla `meta`, con prefijo: las carpetas de antes no necesitan migración.
class SqliteLocalState implements LocalState {
  constructor(
    private readonly meta: (key: string) => string | null,
    private readonly setMeta: StatementSync,
  ) {}

  async get(key: string): Promise<string | null> {
    return this.meta(`local:${key}`)
  }

  async set(key: string, value: string): Promise<void> {
    this.setMeta.run(`local:${key}`, value)
  }
}

export class SqliteStore implements Store {
  readonly local: LocalState
  /** Órdenes por enviar, en el mismo archivo y por tanto ligadas a la misma cuenta. */
  readonly outbox: Outbox
  /** Lo que Kairo ha hecho en este equipo. */
  readonly history: History

  private readonly db: DatabaseSync
  private readonly select: StatementSync
  private readonly upsert: StatementSync
  private readonly getMeta: StatementSync
  private readonly setMeta: StatementSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)

    let history: History
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL')
      this.transaction(() => {
        const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version)
        if (version > VERSION) throw new Error('Esta carpeta la creó una versión más nueva de Kairo. Actualiza la app.')
        if (version === VERSION) return
        this.db.exec(`
          CREATE TABLE records (key TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, state TEXT NOT NULL);
          CREATE TABLE unread (key TEXT PRIMARY KEY, json TEXT NOT NULL);
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          PRAGMA user_version = ${VERSION};
        `)
      })
      // Tabla añadida sin subir la versión: las carpetas de antes siguen abriendo y ninguna app anterior la toca.
      this.db.exec('CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, json TEXT NOT NULL, reason TEXT)')
      history = createHistory(this.db)
    } catch (error) {
      this.db.close()
      throw error
    }

    this.select = this.db.prepare('SELECT json, state FROM records WHERE key = ?')
    this.upsert = this.db.prepare(
      `INSERT INTO records (key, kind, json, state) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET json = excluded.json, state = excluded.state`,
    )
    this.getMeta = this.db.prepare('SELECT value FROM meta WHERE key = ?')
    this.setMeta = this.db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    )

    this.local = new SqliteLocalState((key) => this.meta(key), this.setMeta)
    this.outbox = new SqliteOutbox(this.db)
    this.history = history
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private meta(key: string): string | null {
    const row = this.getMeta.get(key)
    return row ? String(row.value) : null
  }

  private readCursor(): number {
    return z.coerce.number().int().min(0).catch(0).parse(this.meta('cursor') ?? 0)
  }

  private readServerTime(): number {
    return z.coerce.number().int().min(0).catch(0).parse(this.meta('serverTime') ?? 0)
  }

  // La hora con la que se juzga si un sello está adelantado.
  private now(): number {
    return Math.max(Date.now(), this.readServerTime())
  }

  private unread(): unknown[] {
    return this.db
      .prepare('SELECT json FROM unread ORDER BY rowid')
      .all()
      .map((row) => parseJson(row.json))
      .filter((raw) => raw !== undefined)
  }

  private all() {
    return this.db.prepare('SELECT json FROM records ORDER BY rowid').all()
  }

  private write(record: AnyRec, state: (current: State | undefined) => State) {
    const key = recordKey(record)
    const row = this.select.get(key)
    const current = row ? decode(row.json) : null
    const merged = current ? mergeStored(current, record, this.now()) : record
    this.upsert.run(key, record.kind, JSON.stringify(merged), state(row?.state as State | undefined))
  }

  private settle(sent: AnyRec[], state: State) {
    const update = this.db.prepare('UPDATE records SET state = ? WHERE key = ?')
    this.transaction(() => {
      for (const record of sent) {
        const key = recordKey(record)
        const row = this.select.get(key)
        const current = row?.state === 'pendiente' ? decode(row.json) : null
        if (current && canonical(current.stamps) === canonical(record.stamps)) update.run(state, key)
      }
    })
  }

  async list(kind: Kind): Promise<AnyRec[]> {
    return records(this.db.prepare('SELECT json FROM records WHERE kind = ? ORDER BY rowid').all(kind))
  }

  async saveLocal(record: AnyRec): Promise<void> {
    this.transaction(() => this.write(record, () => 'pendiente'))
  }

  async applyRemote(incoming: AnyRec[], cursor: number, unreadable: unknown[] = []): Promise<void> {
    this.transaction(() => {
      const forget = this.db.prepare('DELETE FROM unread WHERE key = ?')
      const keep = this.db.prepare('INSERT INTO unread (key, json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET json = excluded.json')
      for (const record of incoming) {
        this.write(record, (current) => current ?? 'enviado')
        forget.run(recordKey(record))
      }
      for (const raw of unreadable) keep.run(recordKey(raw), JSON.stringify(raw) ?? 'null')
      this.setMeta.run('cursor', String(Math.max(this.readCursor(), cursor)))
    })
  }

  async pending(limit: number): Promise<AnyRec[]> {
    // Las dañadas no cuentan para el límite: taparían a las demás.
    const rows = this.db.prepare(`SELECT json FROM records WHERE state = 'pendiente' ORDER BY rowid`).all()
    return records(rows).slice(0, limit)
  }

  async markSent(sent: AnyRec[]): Promise<void> {
    this.settle(sent, 'enviado')
  }

  async setAside(rejected: AnyRec[]): Promise<void> {
    this.settle(rejected, 'apartado')
  }

  async aside(): Promise<Aside> {
    const local = records(this.db.prepare(`SELECT json FROM records WHERE state = 'apartado' ORDER BY rowid`).all())
    return { remote: this.unread(), local }
  }

  async cursor(): Promise<number> {
    return this.readCursor()
  }

  async serverTime(): Promise<number> {
    return this.readServerTime()
  }

  async seeServerTime(ms: number): Promise<void> {
    this.transaction(() => void this.setMeta.run('serverTime', String(Math.max(this.readServerTime(), ms))))
  }

  async lastStamp(): Promise<Stamp | null> {
    return maxStamp([...records(this.all()), ...this.unread()], this.now())
  }

  /** Liga la carpeta a la primera cuenta que entra; con cualquier otra lanza `AccountMismatchError`. */
  bindAccount(url: string, userId: string): void {
    const account = JSON.stringify([new URL(url).origin, userId])
    this.transaction(() => {
      const bound = this.meta('account')
      if (bound === null) this.setMeta.run('account', account)
      else if (bound !== account) throw new AccountMismatchError()
    })
  }

  /** Filas que no se pueden leer. */
  damaged(): number {
    const rows = this.all()
    return rows.length - records(rows).length
  }

  close(): void {
    this.db.close()
  }
}
