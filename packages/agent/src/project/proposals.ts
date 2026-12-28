import { payloadHash } from '@kairo/core'
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'
import { APPLY_ACTION } from './changes.js'

/**
 * Lo que este equipo propuso. La firma de una aprobación no lleva clave: sin esto, una fila fabricada
 * en la nube se aplicaría igual.
 */
const KEY = 'propuestas'
const MAX = 200

const listSchema = z.array(z.strictObject({ orderId: z.string().min(1).max(100), hash: z.string().min(1).max(128) })).max(MAX)

type Sha256 = (text: string) => string

// Dañado: no se propuso nada.
async function read(local: LocalState) {
  try {
    return listSchema.parse(JSON.parse((await local.get(KEY)) ?? '[]'))
  } catch {
    return []
  }
}

/** Antes de pedir la aprobación. Una orden tiene una sola propuesta vigente. */
export async function rememberProposal(local: LocalState, orderId: string, preview: unknown, sha256: Sha256): Promise<void> {
  const others = (await read(local)).filter((each) => each.orderId !== orderId)
  const entry = { orderId, hash: payloadHash(APPLY_ACTION, preview, sha256) }
  await local.set(KEY, JSON.stringify([...others, entry].slice(-MAX)))
}

/** Si esto es, byte a byte en su forma canónica, lo que se propuso aquí para esa orden. */
export async function wasProposed(local: LocalState, orderId: string, preview: unknown, sha256: Sha256): Promise<boolean> {
  const hash = payloadHash(APPLY_ACTION, preview, sha256)
  return (await read(local)).some((each) => each.orderId === orderId && each.hash === hash)
}
