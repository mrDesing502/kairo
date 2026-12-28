import { AccountMismatchError } from '@kairo/agent'
import {
  createOrderSender,
  createSupabaseRemote,
  createSync,
  sendOutbox,
  type Clock,
  type Device,
  type Outbox,
  type RpcClient,
  type Store,
} from '@kairo/core'
import { z } from 'zod'
import type { Cloud } from './app.js'

/** Lo que se usa de `SupabaseClient`. */
export type CloudClient = RpcClient & {
  auth: {
    signInWithPassword(credentials: { email: string; password: string }): Promise<{
      data: { user: { id: string } | null }
      error: { status?: number; message: string } | null
    }>
    signOut(options: { scope: 'local' }): Promise<unknown>
  }
}

type Options = {
  client: CloudClient
  url: string
  store: Store & { bindAccount(url: string, userId: string): void }
  clock: Clock
  /** Órdenes por enviar en cada sincronización. */
  outbox?: Outbox
}

function explain(status: number | undefined): string {
  if (status === 0) return 'Sin conexión. Inténtalo de nuevo más tarde.'
  if (status === 540) return 'El proyecto de Supabase está pausado.'
  if (status === 400) return 'Correo o contraseña incorrectos.'
  return 'No pude entrar. Inténtalo de nuevo.'
}

export function createCloud({ client, url, store, clock, outbox }: Options): Cloud & { signOut(): Promise<void> } {
  const flush = outbox && (() => sendOutbox(outbox, createOrderSender(client)))
  const sync = createSync(store, createSupabaseRemote(client), clock, flush)
  let signedIn = false
  const signOut = async () => {
    signedIn = false
    await client.auth.signOut({ scope: 'local' })
  }

  return {
    async signIn(email, password) {
      // Primero se cierra lo anterior: si algo falla, no queda una sesión a medias.
      if (signedIn) await signOut()
      const { data, error } = await client.auth.signInWithPassword({ email, password })
      if (error || !data.user) return explain(error?.status)
      try {
        store.bindAccount(url, data.user.id)
      } catch (failure) {
        await signOut()
        if (failure instanceof AccountMismatchError) return failure.message
        throw failure
      }
      signedIn = true
      return null
    },
    signOut: async () => {
      if (signedIn) await signOut()
    },
    async claimDay(day: string, device: Device) {
      const { data, error } = await client.rpc('claim_daily', { p_day: day, p_device: device })
      if (error) throw new Error(error.message)
      return z.boolean().parse(data)
    },
    syncNow: async () => (signedIn ? sync.syncNow() : 'sin_sesion'),
    state: () => (signedIn ? sync.state() : 'sin_sesion'),
  }
}
