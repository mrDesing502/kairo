/**
 * Quién dijo «sí» a un comando. La nube no basta: con la sesión robada se puede marcar `aprobada`. Vale el «sí»
 * dado en este equipo, o una prueba hecha con la clave de comandos, que solo conoce la persona.
 */
import { canonical } from '@kairo/core'
import { createHmac, scrypt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'
import { refuse } from './refused.js'

export const MIN_COMMAND_KEY = 12

const YES_KEY = 'comandos-aprobados'
const KEY = 'clave-comandos'
const MAX_YES = 200
const MAX_FAILURES = 5
// Fija: la misma frase tiene que dar la misma clave en el equipo que aprueba y en el que ejecuta.
const SALT = 'kairo:clave-comandos:v1'
const DOMAIN = 'kairo:aprobar-comando:v1'
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }

export type CommandApproval = { approvalId: string; orderId: string; hash: string }

const yesSchema = z
  .array(z.strictObject({ approvalId: z.string(), orderId: z.string(), hash: z.string() }))
  .max(MAX_YES)

const keySchema = z.strictObject({
  clave: z.string().regex(/^[0-9a-f]{64}$/),
  /** Las aprobaciones con una prueba mala desde la última buena. */
  fallos: z.array(z.string()).max(MAX_FAILURES),
})

export function deriveCommandKey(phrase: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(phrase.normalize('NFC'), SALT, 32, COST, (error, key) => (error ? reject(error) : resolve(key)))
  })
}

const mac = (key: Buffer, { approvalId, orderId, hash }: CommandApproval) =>
  createHmac('sha256', key).update(canonical([DOMAIN, approvalId, orderId, hash])).digest()

/** Lo que se manda a la nube al aprobar desde otro equipo: solo sirve para esa aprobación. */
export const commandProof = (key: Buffer, approval: CommandApproval): string => mac(key, approval).toString('hex')

/** `false` si es demasiado corta. Guarda solo la derivada y desbloquea. */
export async function saveCommandKey(local: LocalState, phrase: string): Promise<boolean> {
  if ([...phrase.normalize('NFC')].length < MIN_COMMAND_KEY) return false
  const clave = (await deriveCommandKey(phrase)).toString('hex')
  await local.set(KEY, JSON.stringify({ clave, fallos: [] }))
  return true
}

export async function removeCommandKey(local: LocalState): Promise<void> {
  await local.set(KEY, '')
}

// Dañado: nadie dijo que sí.
async function yeses(local: LocalState) {
  try {
    return yesSchema.parse(JSON.parse((await local.get(YES_KEY)) || '[]'))
  } catch {
    return []
  }
}

/** El «sí» dado en este equipo, con lo que se mostró. */
export async function rememberYes(local: LocalState, { approvalId, orderId, hash }: CommandApproval): Promise<void> {
  const others = (await yeses(local)).filter((each) => each.approvalId !== approvalId)
  await local.set(YES_KEY, JSON.stringify([...others, { approvalId, orderId, hash }].slice(-MAX_YES)))
}

async function storedKey(local: LocalState) {
  const stored = await local.get(KEY)
  if (!stored) refuse('Ese comando no se aprobó en este equipo y aquí no hay clave de comandos: apruébalo en este equipo.')
  try {
    return keySchema.parse(JSON.parse(stored))
  } catch {
    refuse('La clave de comandos guardada en este equipo está dañada: no se ejecuta. Ponla de nuevo con /clave-comandos.')
  }
}

/** Se niega si no hay un «sí» de este equipo ni una prueba válida de la clave. */
export async function requireCommandYes(local: LocalState, approval: CommandApproval, proof: string | null): Promise<void> {
  const here = (await yeses(local)).some(
    (each) => each.approvalId === approval.approvalId && each.orderId === approval.orderId && each.hash === approval.hash,
  )
  if (here) return
  if (!proof) {
    refuse('Ese comando no se aprobó en este equipo: apruébalo aquí, o desde otro con la clave de comandos.')
  }
  const { clave, fallos } = await storedKey(local)
  if (fallos.length >= MAX_FAILURES) {
    refuse('La clave de comandos está bloqueada por demasiados intentos: ponla de nuevo aquí con /clave-comandos.')
  }
  // Una aprobación que ya falló no vuelve a probarse ni a contar.
  const failed = fallos.includes(approval.approvalId)
  const given = Buffer.from(proof, 'hex')
  const expected = mac(Buffer.from(clave, 'hex'), approval)
  const valid = !failed && proof.length === 64 && given.length === expected.length && timingSafeEqual(given, expected)
  const next = valid ? [] : failed ? fallos : [...fallos, approval.approvalId]
  if (next.length !== fallos.length) await local.set(KEY, JSON.stringify({ clave, fallos: next }))
  if (!valid) refuse('La clave de comandos no coincide: no se ejecuta.')
}
