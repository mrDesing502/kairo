import type { SyncState } from '@kairo/core'

export type AuthCheck = 'ok' | 'sin_conexion' | 'sin_sesion' | 'pausado'

type Options = {
  isOnline: () => Promise<boolean>
  checkSession: () => Promise<AuthCheck>
  sync: () => Promise<SyncState>
  /** Al final de cada vuelta: la pantalla vuelve a leer las tareas. */
  onSettled: (state: SyncState) => void
}

export function createSyncController({ isOnline, checkSession, sync, onSettled }: Options) {
  let running: Promise<void> | null = null
  let again = false

  async function once(): Promise<SyncState> {
    try {
      if (!(await isOnline())) return 'sin_conexion'
      const auth = await checkSession()
      return auth === 'ok' ? await sync() : auth
    } catch {
      return 'error'
    }
  }

  async function run() {
    try {
      do {
        again = false
        onSettled(await once())
      } while (again)
    } finally {
      running = null
    }
  }

  return {
    /** Si ya hay una vuelta en marcha, se hace otra al terminar: lo recién guardado no espera 30 s. */
    request(): Promise<void> {
      if (running) again = true
      else running = run()
      return running
    },
  }
}
