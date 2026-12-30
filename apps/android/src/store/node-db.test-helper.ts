import { DatabaseSync } from 'node:sqlite'
import type { Db } from './expo-store'

/** Lo que el puente nativo hace con un texto: UTF-8 al guardar (un sustituto suelto se pierde). */
const toNative = (text: string) => Buffer.from(text, 'utf8').toString('utf8')
/** Al leer, expo-sqlite corta en el primer carácter nulo. */
const fromNative = (value: unknown) => (typeof value === 'string' ? (value.split('\u0000')[0] ?? '') : value)

/**
 * `node:sqlite` comportándose como expo-sqlite: todo es asíncrono y `withTransactionAsync` es un BEGIN
 * sobre la misma conexión, así que otra llamada simultánea se cuela en la transacción o no puede empezar otra.
 */
export function createNodeDb(path: string): Db & { close(): void } {
  const raw = new DatabaseSync(path)
  const later = () => new Promise<void>((resolve) => setImmediate(resolve))
  const db = {
    async execAsync(source: string) {
      await later()
      raw.exec(source)
    },
    async runAsync(source: string, params: string[]) {
      await later()
      raw.prepare(source).run(...params.map(toNative))
    },
    async getAllAsync(source: string, params: string[]) {
      await later()
      return raw
        .prepare(source)
        .all(...params.map(toNative))
        .map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, fromNative(value)])))
    },
    async withTransactionAsync(task: () => Promise<void>) {
      try {
        await db.execAsync('BEGIN')
        await task()
        await db.execAsync('COMMIT')
      } catch (error) {
        try {
          await db.execAsync('ROLLBACK')
        } catch {
          // Se conserva el error original.
        }
        throw error
      }
    },
    close: () => raw.close(),
  }
  return db
}
