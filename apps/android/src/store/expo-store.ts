import { KINDS, maxStamp, mergeStored, recordKey, canonical, type AnyRec, type Store } from '@kairo/core'
import { z } from 'zod'
import { createSerial } from '../serial'

/** Lo que se usa de `SQLiteDatabase`, para probar el almacén sin un teléfono. */
export interface Db {
  execAsync(source: string): Promise<void>
  runAsync(source: string, params: string[]): Promise<unknown>
  getAllAsync(source: string, params: string[]): Promise<unknown[]>
  withTransactionAsync(task: () => Promise<void>): Promise<void>
}

export interface ExpoStore extends Store {
  /** Liga la base a la primera cuenta que entra; con cualquier otra lanza `AccountMismatchError`. */
  bindAccount(url: string, userId: string): Promise<void>
}

export class AccountMismatchError extends Error {
  constructor() {
    super('Este teléfono ya está ligado a otra cuenta. Entra con la cuenta de antes para no mezclar las listas.')
    this.name = 'AccountMismatchError'
  }
}

const VERSION = 1

/** Más laxa que el sobre de red a propósito: un registro que no se puede enviar sigue siendo del usuario. */
const diskRecord = z.object({
  kind: z.enum(KINDS),
  id: z.string(),
  createdAt: z.string(),
  fields: z.record(z.string(), z.unknown()),
  stamps: z.record(z.string(), z.string()),
})

type State = 'enviado' | 'pendiente' | 'apartado'

/**
 * expo-sqlite pasa los textos como UTF-8 y los corta en el primer nulo. `JSON.stringify` ya escapa el nulo;
 * los sustitutos sueltos se escapan aquí por si el motor de JavaScript no lo hace.
 */
const toJson = (value: unknown): string =>
  (JSON.stringify(value) ?? 'null').replace(
    /[\ud800-\udfff]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16)}`,
  )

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

const column = (row: unknown, name: string): unknown => (row as Record<string, unknown> | undefined)?.[name]

export async function createExpoStore(db: Db): Promise<ExpoStore> {
  // Una sola cola: `withTransactionAsync` no es exclusiva y otra llamada se colaría dentro.
  const serial = createSerial()

  async function transaction(work: () => Promise<void>): Promise<void> {
    await db.withTransactionAsync(work)
  }

  const rows = (sql: string, ...params: string[]) => db.getAllAsync(sql, params)
  const run = (sql: string, ...params: string[]) => db.runAsync(sql, params)
  const records = async (sql: string, ...params: string[]): Promise<AnyRec[]> =>
    (await rows(sql, ...params)).map((row) => decode(column(row, 'json'))).filter((record) => record !== null)

  await db.execAsync('PRAGMA journal_mode = WAL')
  await transaction(async () => {
    const version = Number(column((await rows('PRAGMA user_version'))[0], 'user_version'))
    if (version > VERSION) throw new Error('Estos datos los creó una versión más nueva de Kairo. Actualiza la app.')
    if (version === VERSION) return
    await db.execAsync(`
      CREATE TABLE records (key TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE unread (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = ${VERSION};
    `)
  })

  const meta = async (key: string): Promise<string | null> => {
    const [row] = await rows('SELECT value FROM meta WHERE key = ?', key)
    return row ? String(column(row, 'value')) : null
  }
  const setMeta = (key: string, value: string) =>
    run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value)
  const readCursor = async () => z.coerce.number().int().min(0).catch(0).parse((await meta('cursor')) ?? 0)
  const serverTime = async () => z.coerce.number().int().min(0).catch(0).parse((await meta('serverTime')) ?? 0)
  // La hora con la que se juzga si un sello está adelantado.
  const now = async () => Math.max(Date.now(), await serverTime())
  const unread = async (): Promise<unknown[]> =>
    (await rows('SELECT json FROM unread ORDER BY rowid'))
      .map((row) => parseJson(column(row, 'json')))
      .filter((raw) => raw !== undefined)
  const select = async (key: string) => (await rows('SELECT json, state FROM records WHERE key = ?', key))[0]

  async function write(record: AnyRec, state: (current: State | undefined) => State) {
    const key = toJson([record.kind, record.id])
    const row = await select(key)
    const current = row ? decode(column(row, 'json')) : null
    const merged = current ? mergeStored(current, record, await now()) : record
    await run(
      `INSERT INTO records (key, kind, json, state) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET json = excluded.json, state = excluded.state`,
      key,
      record.kind,
      toJson(merged),
      state(column(row, 'state') as State | undefined),
    )
  }

  /** Cambia el estado solo de lo que sigue pendiente con los mismos sellos. */
  const settle = (sent: AnyRec[], state: State) =>
    serial(() =>
      transaction(async () => {
        for (const record of sent) {
          const key = toJson([record.kind, record.id])
          const row = await select(key)
          const current = row ? decode(column(row, 'json')) : null
          if (!current || column(row, 'state') !== 'pendiente') continue
          if (canonical(current.stamps) !== canonical(record.stamps)) continue
          await run('UPDATE records SET state = ? WHERE key = ?', state, key)
        }
      }),
    )

  return {
    list: (kind) => serial(() => records('SELECT json FROM records WHERE kind = ? ORDER BY rowid', kind)),
    saveLocal: (record) => serial(() => transaction(() => write(record, () => 'pendiente'))),
    applyRemote: (incoming, cursor, unreadable = []) =>
      serial(() =>
        transaction(async () => {
          for (const record of incoming) {
            await write(record, (current) => current ?? 'enviado')
            await run('DELETE FROM unread WHERE key = ?', toJson(recordKey(record)))
          }
          for (const raw of unreadable) {
            await run(
              'INSERT INTO unread (key, json) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET json = excluded.json',
              toJson(recordKey(raw)),
              toJson(raw),
            )
          }
          await setMeta('cursor', String(Math.max(await readCursor(), cursor)))
        }),
      ),
    pending: (limit) =>
      // Las dañadas no cuentan para el límite: taparían a las demás.
      serial(async () =>
        (await records(`SELECT json FROM records WHERE state = 'pendiente' ORDER BY rowid`)).slice(0, limit),
      ),
    markSent: (sent) => settle(sent, 'enviado'),
    setAside: (rejected) => settle(rejected, 'apartado'),
    aside: () =>
      serial(async () => ({
        remote: await unread(),
        local: await records(`SELECT json FROM records WHERE state = 'apartado' ORDER BY rowid`),
      })),
    cursor: () => serial(readCursor),
    lastStamp: () =>
      serial(async () =>
        maxStamp([...(await records('SELECT json FROM records')), ...(await unread())], await now()),
      ),
    serverTime: () => serial(serverTime),
    seeServerTime: (ms) =>
      serial(() => transaction(async () => void (await setMeta('serverTime', String(Math.max(await serverTime(), ms)))))),
    bindAccount: (url, userId) =>
      serial(() =>
        transaction(async () => {
          const account = toJson([new URL(url).origin, userId])
          const bound = await meta('account')
          if (bound === null) await setMeta('account', account)
          else if (bound !== account) throw new AccountMismatchError()
        }),
      ),
  }
}
