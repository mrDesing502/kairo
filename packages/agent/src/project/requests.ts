import { canonical } from '@kairo/core'
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'

/**
 * Lo que se pidió en este equipo. Quien tenga la sesión puede crear órdenes en la nube, y prepararlas ya
 * sube código al resultado o a lo que se aprueba: solo se prepara lo anotado aquí, y una vez.
 */
const KEY = 'pedidos'
const MAX = 200

const entrySchema = z.strictObject({
  orderId: z.string().min(1).max(100),
  hash: z.string().min(1).max(128),
  used: z.boolean().optional(),
})
const listSchema = z.array(entrySchema).max(MAX)

type Entry = z.infer<typeof entrySchema>
type Sha256 = (text: string) => string
type Requested = { id: string; type: string; project?: string | null; request: string }

// Dañado: no se pidió nada.
async function read(local: LocalState): Promise<Entry[]> {
  try {
    return listSchema.parse(JSON.parse((await local.get(KEY)) ?? '[]'))
  } catch {
    return []
  }
}

// La escriben la CLI y el ejecutor: leer y guardar van en serie para no pisarse.
let turn: Promise<unknown> = Promise.resolve()

function change(local: LocalState, edit: (entries: Entry[]) => Entry[]): Promise<void> {
  const next = turn.then(async () => local.set(KEY, JSON.stringify(edit(await read(local)).slice(-MAX))))
  turn = next.catch(() => {})
  return next
}

// Lo mismo antes de enviarla que al volver de la base.
const entryFor = ({ id, type, project, request }: Requested, sha256: Sha256) => ({
  orderId: id.toLowerCase(),
  hash: sha256(canonical({ id: id.toLowerCase(), type, project: project?.trim() ?? null, request: request.trim() })),
})

/** Antes de enviarla. */
export async function rememberRequest(local: LocalState, order: Requested, sha256: Sha256): Promise<void> {
  const entry = entryFor(order, sha256)
  await change(local, (entries) => [...entries.filter((each) => each.orderId !== entry.orderId), entry])
}

/** Gasta o libera la anotación de una orden. Nunca la crea: eso solo lo hace pedirla. */
export async function setRequestUsed(local: LocalState, orderId: string, used: boolean): Promise<void> {
  const id = orderId.toLowerCase()
  await change(local, (entries) => entries.map((each) => (each.orderId === id ? { ...each, used } : each)))
}

/** Cómo está esta orden, con ese pedido y ese proyecto: `ajena` si no se pidió aquí. */
export async function requestState(local: LocalState, order: Requested, sha256: Sha256): Promise<'libre' | 'gastada' | 'ajena'> {
  const entry = entryFor(order, sha256)
  const found = (await read(local)).find((each) => each.orderId === entry.orderId && each.hash === entry.hash)
  if (!found) return 'ajena'
  return found.used ? 'gastada' : 'libre'
}

/** Si se pidió aquí y todavía no se preparó. */
export async function wasRequestedHere(local: LocalState, order: Requested, sha256: Sha256): Promise<boolean> {
  return (await requestState(local, order, sha256)) === 'libre'
}
