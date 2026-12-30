import * as Network from 'expo-network'
import type { SyncState } from '@kairo/core'
import { useCallback, useEffect, useState } from 'react'
import { AppState } from 'react-native'
import type { Services } from '../services'
import { createSyncController } from '../sync-controller'
import { loadViews, type Views } from '../views'

const EVERY_MS = 30_000
const EMPTY: Views = { tasks: [], counts: { telefono: 0, nube: 0, mac: 0 } }

/** Las tareas y el estado de la sincronización, que corre al abrir, al volver, al reconectar y cada 30 s. */
export function useTasks(services: Services) {
  const [views, setViews] = useState<Views>(EMPTY)
  const [loaded, setLoaded] = useState(false)
  const [readError, setReadError] = useState(false)
  const [state, setState] = useState<SyncState | null>(null)
  const [now, setNow] = useState(() => new Date())

  const refresh = useCallback(async () => {
    setNow(new Date())
    try {
      setViews(await loadViews(services.store))
      setLoaded(true)
      setReadError(false)
    } catch {
      setReadError(true)
    }
  }, [services])

  const [controller] = useState(() =>
    createSyncController({
      isOnline: services.isOnline,
      checkSession: services.checkSession,
      sync: services.sync,
      onSettled: (next) => {
        setState(next)
        void refresh()
      },
    }),
  )

  const sync = useCallback(() => void controller.request(), [controller])

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    const start = () => {
      clearInterval(timer)
      sync()
      timer = setInterval(sync, EVERY_MS)
    }
    void refresh()
    if (AppState.currentState !== 'background') start()
    const app = AppState.addEventListener('change', (next) => {
      services.setForeground(next === 'active')
      if (next === 'active') {
        void refresh()
        start()
      } else {
        clearInterval(timer)
      }
    })
    // Sin internet se sabe al momento; al volver, se envía lo pendiente.
    const network = Network.addNetworkStateListener(sync)
    const signedOut = services.onSignedOut(() => setState('sin_sesion'))
    return () => {
      clearInterval(timer)
      app.remove()
      network.remove()
      signedOut()
    }
  }, [services, refresh, sync])

  /** Tras guardar: primero se muestra lo local y luego se intenta enviar. */
  const saved = useCallback(async () => {
    await refresh()
    sync()
  }, [refresh, sync])

  return { ...views, loaded, readError, state, now, saved }
}
