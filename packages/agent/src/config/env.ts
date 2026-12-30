import { posix } from 'node:path'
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

/** n8n solo se usa en este equipo. */
function localUrl(value: string): boolean {
  if (!URL.canParse(value)) return false
  const { protocol, hostname, username, password } = new URL(value)
  return (protocol === 'http:' || protocol === 'https:') && LOOPBACK.has(hostname) && !username && !password
}

/** En Windows, con unidad y `.exe`: un `.cmd` pasaría por el intérprete. */
function programPath(value: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' ? /^[a-z]:[\\/].*\.exe$/i.test(value) : posix.isAbsolute(value)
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
    N8N_BASE_URL: optional.refine(
      (value) => value === undefined || localUrl(value),
      'N8N_BASE_URL debe ser una dirección de este equipo, como http://127.0.0.1:5678.',
    ),
    N8N_TOKEN: optional.refine(
      (value) => value === undefined || /^[\x21-\x7e]+$/.test(value),
      'N8N_TOKEN no puede tener espacios ni saltos de línea.',
    ),
    OPENBOARD_BIN: optional,
  })
  .refine(
    (env) => (env.SUPABASE_URL === undefined) === (env.SUPABASE_PUBLISHABLE_KEY === undefined),
    'Define SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY juntas, o ninguna.',
  )
  .refine(
    (env) => (env.N8N_BASE_URL === undefined) === (env.N8N_TOKEN === undefined),
    'Define N8N_BASE_URL y N8N_TOKEN juntas, o ninguna.',
  )

/** Lo que Kairo lee del entorno: nada de esto llega a un programa que lance. */
export const ENV_NAMES: readonly string[] = Object.keys(envSchema.shape)

export type Env = {
  supabase: { url: string; key: string } | null
  n8n: { baseUrl: string; token: string } | null
  /** La ruta del comando `openboard`, si se configuró. */
  openboard: string | null
}

/** Sin Supabase, Kairo funciona solo en este equipo. */
export function readEnv(source: Record<string, string | undefined>, platform = process.platform): Env {
  const parsed = envSchema.safeParse(source)
  if (!parsed.success) throw new Error(parsed.error.issues.map((issue) => issue.message).join(' '))
  const { SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key } = parsed.data
  const { N8N_BASE_URL: baseUrl, N8N_TOKEN: token } = parsed.data
  const openboard = parsed.data.OPENBOARD_BIN ?? null
  if (openboard && !programPath(openboard, platform)) {
    throw new Error('OPENBOARD_BIN debe ser la ruta absoluta de openboard (en Windows, de openboard.exe).')
  }
  return {
    openboard,
    supabase: url && key ? { url, key } : null,
    n8n: baseUrl && token ? { baseUrl: baseUrl.replace(/\/+$/, ''), token } : null,
  }
}
