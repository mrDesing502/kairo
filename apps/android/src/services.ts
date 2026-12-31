import { createClock, createSupabaseRemote, createSync } from '@kairo/core'
import { createClient } from '@supabase/supabase-js'
import * as Crypto from 'expo-crypto'
import * as Network from 'expo-network'
import * as SecureStore from 'expo-secure-store'
import * as SQLite from 'expo-sqlite'
import { AppState } from 'react-native'
import { createAdder, type AddResult } from './add-task'
import { checkSession, createAuth, createFetch, guardAccount, readStoredUser } from './auth'
import { createChunkedStorage } from './session-storage'
import { AccountMismatchError, createExpoStore, type ExpoStore } from './store/expo-store'
import type { AuthCheck } from './sync-controller'
import type { SyncState } from '@kairo/core'

const SESSION_KEY = 'kairo-session'

export type Services = {
  store: ExpoStore
  add: (text: string, literal: boolean) => Promise<AddResult>
  signIn: (email: string, password: string) => Promise<string | null>
  signOut: () => Promise<void>
  isOnline: () => Promise<boolean>
  checkSession: () => Promise<AuthCheck>
  sync: () => Promise<SyncState>
  /** Avisa si supabase-js descarta la sesión porque el servidor ya no la acepta. */
  onSignedOut: (listener: () => void) => () => void
  /** La renovación automática del acceso solo corre con la app a la vista. */
  setForeground: (active: boolean) => void
}

export async function startServices({ url, key }: { url: string; key: string }) {
  const store = await createExpoStore(await SQLite.openDatabaseAsync('kairo.db'))
  const clock = createClock('telefono', Date.now, (await store.lastStamp()) ?? undefined)
  clock.seeServerTime(await store.serverTime())
  const storage = guardAccount(createChunkedStorage(SecureStore), SESSION_KEY, (userId) =>
    store.bindAccount(url, userId),
  )
  const net = createFetch(fetch)
  const client = createClient(url, key, {
    auth: {
      storage,
      storageKey: SESSION_KEY,
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
    },
    global: { fetch: net.fetch },
  })
  const auth = createAuth({ client: client.auth, store, url })
  const sync = createSync(store, createSupabaseRemote(client), clock)

  const setForeground = (active: boolean) =>
    void (active ? client.auth.startAutoRefresh() : client.auth.stopAutoRefresh())
  setForeground(AppState.currentState === 'active')

  const signOut = async () => {
    try {
      await auth.signOut()
    } finally {
      await storage.removeItem(SESSION_KEY)
    }
  }

  const services: Services = {
    store,
    add: createAdder({ store, clock, newId: () => Crypto.randomUUID(), now: () => new Date() }),
    signIn: auth.signIn,
    signOut,
    async isOnline() {
      const { isConnected, isInternetReachable } = await Network.getNetworkStateAsync()
      return isConnected !== false && isInternetReachable !== false
    },
    checkSession: () => checkSession(() => client.auth.getSession(), net.paused),
    sync: () => sync.syncNow(),
    onSignedOut(listener) {
      const { data } = client.auth.onAuthStateChange((event) => {
        if (event === 'SIGNED_OUT') listener()
      })
      return () => data.subscription.unsubscribe()
    },
    setForeground,
  }

  // Se lee del almacén seguro, sin red: con la sesión guardada se puede anotar sin internet.
  const userId = await readStoredUser(storage, SESSION_KEY)
  if (userId === null) return { services, signedIn: false, message: null }
  try {
    await store.bindAccount(url, userId)
  } catch (error) {
    // Un fallo del disco no es motivo para perder la sesión.
    if (!(error instanceof AccountMismatchError)) throw error
    await signOut()
    return { services, signedIn: false, message: error.message }
  }
  return { services, signedIn: true, message: null }
}
