import { z } from 'zod'

export type Config = { ok: true; url: string; key: string } | { ok: false; message: string }

const schema = z.object({
  url: z.string().trim().pipe(z.url({ protocol: /^https?$/ })),
  key: z.string().trim().min(1),
})

const NAMES = { url: 'EXPO_PUBLIC_SUPABASE_URL', key: 'EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY' } as const

/** La clave de servicio salta todas las reglas de la base: nunca va dentro de una app. */
function isServiceKey(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true
  const payload = key.split('.')[1]
  if (!payload) return false
  try {
    const claims: unknown = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
    return z.object({ role: z.literal('service_role') }).safeParse(claims).success
  } catch {
    return false
  }
}

export function readConfig(env: { url: string | undefined; key: string | undefined }): Config {
  const parsed = schema.safeParse(env)
  if (!parsed.success) {
    const missing = [...new Set(parsed.error.issues.map((issue) => NAMES[issue.path[0] as keyof typeof NAMES]))]
    return {
      ok: false,
      message: `Falta configurar ${missing.join(' y ')}. Ponlo en apps/android/.env y vuelve a compilar la app.`,
    }
  }
  if (isServiceKey(parsed.data.key)) {
    return { ok: false, message: 'Esa es la clave de servicio de Supabase. Usa la clave publicable.' }
  }
  return { ok: true, ...parsed.data }
}
