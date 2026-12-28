import { z } from 'zod'

const optional = z
  .string()
  .trim()
  .optional()
  .transform((value) => value || undefined)

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** `http` solo en este equipo: la contraseña no viaja sin cifrar. */
function safeUrl(value: string): boolean {
  if (!URL.canParse(value)) return false
  const { protocol, hostname } = new URL(value)
  return protocol === 'https:' || (protocol === 'http:' && LOOPBACK.has(hostname))
}

function isServiceKey(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true
  const payload = key.split('.')[1]
  return payload !== undefined && Buffer.from(payload, 'base64url').toString().includes('"service_role"')
}

const envSchema = z
  .object({
    SUPABASE_URL: optional.refine(
      (value) => value === undefined || safeUrl(value),
      'SUPABASE_URL debe ser una dirección https (http solo en este equipo).',
    ),
    SUPABASE_PUBLISHABLE_KEY: optional.refine(
      (value) => value === undefined || !isServiceKey(value),
      'SUPABASE_PUBLISHABLE_KEY es una clave de servicio. Usa la clave pública.',
    ),
  })
  .refine(
    (env) => (env.SUPABASE_URL === undefined) === (env.SUPABASE_PUBLISHABLE_KEY === undefined),
    'Define SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY juntas, o ninguna.',
  )

export type Env = { supabase: { url: string; key: string } | null }

/** Sin Supabase, Kairo funciona solo en este equipo. */
export function readEnv(source: Record<string, string | undefined>): Env {
  const parsed = envSchema.safeParse(source)
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join(' '))
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key } = parsed.data
  return { supabase: url && key ? { url, key } : null }
}
