/**
 * Opus en el trabajo sobre proyectos. El permiso lo anota solo este equipo, para una orden: nada de lo que
 * llega de la nube puede pedirlo. También se apunta en qué órdenes Claude falló por un error suyo.
 */
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'

const PERMITS = 'permisos-opus'
const FAILURES = 'fallos-claude'
const MAX = 100

const listSchema = z.array(z.string().min(1).max(100)).max(MAX)

// Dañado: ni permisos ni fallos.
async function read(local: LocalState, key: string): Promise<string[]> {
  try {
    return listSchema.parse(JSON.parse((await local.get(key)) ?? '[]'))
  } catch {
    return []
  }
}

// La escriben la CLI y el ejecutor: leer y guardar van en serie.
let turn: Promise<unknown> = Promise.resolve()

function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = turn.then(work)
  turn = next.catch(() => {})
  return next
}

const add = (local: LocalState, key: string, orderId: string) =>
  inTurn(async () => {
    const id = orderId.toLowerCase()
    const others = (await read(local, key)).filter((each) => each !== id)
    await local.set(key, JSON.stringify([...others, id].slice(-MAX)))
  })

/** Quita la anotación y dice si estaba. */
const take = (local: LocalState, key: string, orderId: string) =>
  inTurn(async () => {
    const id = orderId.toLowerCase()
    const all = await read(local, key)
    if (!all.includes(id)) return false
    await local.set(key, JSON.stringify(all.filter((each) => each !== id)))
    return true
  })

export const grantOpus = (local: LocalState, orderId: string): Promise<void> => add(local, PERMITS, orderId)
/** Gasta el permiso: vale una sola preparación. */
export const takeOpus = (local: LocalState, orderId: string): Promise<boolean> => take(local, PERMITS, orderId)
export const noteClaudeError = (local: LocalState, orderId: string): Promise<void> => add(local, FAILURES, orderId)
export const claudeFailed = async (local: LocalState, orderId: string): Promise<boolean> =>
  (await read(local, FAILURES)).includes(orderId.toLowerCase())
