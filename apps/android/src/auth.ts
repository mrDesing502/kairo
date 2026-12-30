import { z } from 'zod'
import { AccountMismatchError, type ExpoStore } from './store/expo-store'
import type { AuthCheck } from './sync-controller'

/** Lo que se usa de `SupabaseClient['auth']`. */
export interface AuthClient {
  signInWithPassword(credentials: { email: string; password: string }): Promise<{
    data: { user: { id: string } | null }
    error: { status?: number; message: string } | null
  }>
  signOut(options: { scope: 'local' }): Promise<unknown>
}

const TIMEOUT_MS = 15_000
const PAUSED = 540

function explain(status: number | undefined): string {
  if (status === 0) return 'Sin conexión. Inténtalo de nuevo cuando vuelva el internet.'
  if (status === PAUSED) return 'El proyecto de Supabase está pausado. Reactívalo y vuelve a entrar.'
  if (status === 400) return 'Correo o contraseña incorrectos.'
  return 'No pude entrar. Inténtalo de nuevo.'
}

export function createAuth({ client, store, url }: { client: AuthClient; store: ExpoStore; url: string }) {
  const signOut = async () => {
    await client.signOut({ scope: 'local' })
  }
  return {
    signOut,
    /** `null` si entró; si no, el motivo en español. */
    async signIn(email: string, password: string): Promise<string | null> {
      if (email.trim() === '' || password === '') return 'Escribe tu correo y tu contraseña.'
      try {
        const { data, error } = await client.signInWithPassword({ email: email.trim(), password })
        if (error || !data.user) return explain(error?.status)
        await store.bindAccount(url, data.user.id)
        return null
      } catch (failure) {
        await signOut()
        return failure instanceof AccountMismatchError ? failure.message : explain(undefined)
      }
    },
  }
}

const storedSession = z.object({ refresh_token: z.string().min(1), user: z.object({ id: z.string().min(1) }) })

type SessionStorage = {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
}

/**
 * Comprueba la cuenta antes de guardar la sesión. supabase-js la guarda antes de avisar de que entró, y una
 * sincronización en ese hueco subiría las tareas a la cuenta equivocada.
 */
export function guardAccount(
  storage: SessionStorage,
  key: string,
  bind: (userId: string) => Promise<void>,
): SessionStorage {
  return {
    ...storage,
    async setItem(name, value) {
      if (name === key) await bind(storedSession.parse(JSON.parse(value)).user.id)
      await storage.setItem(name, value)
    },
  }
}

/** El usuario de la sesión guardada, leído sin red: `getSession` falla sin internet si el acceso venció. */
export async function readStoredUser(
  storage: { getItem(key: string): Promise<string | null> },
  key: string,
): Promise<string | null> {
  try {
    return storedSession.parse(JSON.parse((await storage.getItem(key)) ?? 'null')).user.id
  } catch {
    return null
  }
}

type SessionResult = { data: { session: unknown }; error: { name: string; status?: number } | null }

/** Distingue no tener sesión de no poder renovarla ahora. */
export async function checkSession(
  getSession: () => Promise<SessionResult>,
  paused: () => boolean,
): Promise<AuthCheck> {
  const { data, error } = await getSession()
  if (data.session) return 'ok'
  if (error?.name !== 'AuthRetryableFetchError') return 'sin_sesion'
  return paused() ? 'pausado' : 'sin_conexion'
}

/**
 * `fetch` con límite de tiempo. supabase-js borra la sesión si renovarla responde un error que no
 * reconoce como de red, así que un proyecto pausado o demasiados intentos se presentan como tales.
 */
export function createFetch(base: typeof fetch, timeoutMs = TIMEOUT_MS) {
  let paused = false
  const wrapped: typeof fetch = async (input, init) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    // Hermes no trae `AbortSignal.any` ni `AbortSignal.timeout`.
    init?.signal?.addEventListener('abort', abort)
    if (init?.signal?.aborted) abort()
    const timer = setTimeout(abort, timeoutMs)
    try {
      const response = await base(input, { ...init, signal: controller.signal })
      paused = response.status === PAUSED
      const refreshing = String(input).includes('/auth/v1/token?grant_type=refresh_token')
      if (refreshing && (paused || response.status === 429)) throw new TypeError('No se pudo renovar la sesión')
      return response
    } finally {
      clearTimeout(timer)
      init?.signal?.removeEventListener('abort', abort)
    }
  }
  return { fetch: wrapped, paused: () => paused }
}
