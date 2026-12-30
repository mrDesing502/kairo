/**
 * Quién dijo «sí». La nube no basta: con la sesión robada se puede marcar `aprobada`. Vale el «sí» dado en este
 * equipo, o una prueba hecha con una clave que solo conoce la persona: la de comandos o la de sesión (`session-key`).
 */
import { canonical } from '@kairo/core'
import { createHmac, scrypt, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'
import { refuse } from './refused.js'

export const MIN_COMMAND_KEY = 12

// El nombre es de cuando solo había comandos; la firma guardada incluye la acción.
const YES_KEY = 'comandos-aprobados'
const KEY = 'clave-comandos'
const MAX_YES = 200
export const MAX_FAILURES = 5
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

/** scrypt con el mismo coste para todas las claves; cada tipo de clave usa su sal. */
export function deriveKey(phrase: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(phrase.normalize('NFC'), salt, 32, COST, (error, key) => (error ? reject(error) : resolve(key)))
  })
}

export const deriveCommandKey = (phrase: string): Promise<Buffer> => deriveKey(phrase, SALT)

const mac = (key: Buffer, domain: string, { approvalId, orderId, hash }: CommandApproval) =>
  createHmac('sha256', key).update(canonical([domain, approvalId, orderId, hash])).digest()

/** La prueba para esa aprobación; cada tipo de clave usa su dominio, así una no sirve para la otra. */
export const proofFor = (key: Buffer, domain: string, approval: CommandApproval): string =>
  mac(key, domain, approval).toString('hex')

/** En tiempo constante. */
export function proofMatches(key: Buffer, domain: string, approval: CommandApproval, proof: string): boolean {
  const given = Buffer.from(proof, 'hex')
  const expected = mac(key, domain, approval)
  return proof.length === 64 && given.length === expected.length && timingSafeEqual(given, expected)
}

/** Lo que se manda a la nube al aprobar desde otro equipo: solo sirve para esa aprobación. */
export const commandProof = (key: Buffer, approval: CommandApproval): string => proofFor(key, DOMAIN, approval)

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

/** Un «no» posterior retira el «sí» que hubiera: si no, seguiría valiendo aunque la nube no llegara a enterarse. */
export async function forgetYes(local: LocalState, approvalId: string): Promise<void> {
  const all = await yeses(local)
  const kept = all.filter((each) => each.approvalId !== approvalId)
  if (kept.length !== all.length) await local.set(YES_KEY, JSON.stringify(kept))
}

/** Si el «sí» a justo esto se dio en este equipo. */
export async function saidYes(local: LocalState, approval: CommandApproval): Promise<boolean> {
  return (await yeses(local)).some(
    (each) => each.approvalId === approval.approvalId && each.orderId === approval.orderId && each.hash === approval.hash,
  )
}

/** Se niega si no hay un «sí» de este equipo ni una prueba válida de la clave. */
export async function requireCommandYes(local: LocalState, approval: CommandApproval, proof: string | null): Promise<void> {
  if (await saidYes(local, approval)) return
  if (!proof) {
    refuse('Ese comando no se aprobó en este equipo: apruébalo aquí, o desde otro con la clave de comandos.')
  }
  const { clave, fallos } = await storedKey(local)
  if (fallos.length >= MAX_FAILURES) {
    refuse('La clave de comandos está bloqueada por demasiados intentos: ponla de nuevo aquí con /clave-comandos.')
  }
  // Una aprobación que ya falló no vuelve a probarse ni a contar.
  const failed = fallos.includes(approval.approvalId)
  const valid = !failed && proofMatches(Buffer.from(clave, 'hex'), DOMAIN, approval, proof)
  const next = valid ? [] : failed ? fallos : [...fallos, approval.approvalId]
  if (next.length !== fallos.length) await local.set(KEY, JSON.stringify({ clave, fallos: next }))
  if (!valid) refuse('La clave de comandos no coincide: no se ejecuta.')
}
