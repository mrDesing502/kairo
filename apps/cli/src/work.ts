import type { HistoryEntry } from '@kairo/agent'

type Runner = { start(): void; stop(): Promise<void>; busy(): boolean }

export type WorkControl = {
  /** Al entrar. No arranca dos, ni uno en pausa. */
  start(): void
  pause(): Promise<void>
  resume(): void
  /** Al salir o al perder la sesión. */
  stop(): Promise<void>
  status(): string
  /** El ejecutor está ahora mismo con una orden. */
  busy(): boolean
  /** Lo que haya pasado desde la última vez. */
  notices(): string[]
}

/** `null` si ese paso del ejecutor no es algo que la persona deba saber. */
function noticeFor({ orderId, action, outcome }: HistoryEntry): string | null {
  if (orderId === null) return null
  const id = orderId.slice(0, 8)
  if (action === 'aprobacion-pedida') return `La orden ${id} espera tu aprobación: /aprobar ${id}`
  if (action === 'orden-terminada' && (outcome === 'hecha' || outcome === 'fallida')) {
    return `La orden ${id} terminó: ${outcome}. Míralo en /ordenes.`
  }
  if (action === 'orden-devuelta' && outcome === 'por_revisar') return `La orden ${id} quedó por revisar. Míralo en /ordenes.`
  return null
}

/** `createWorker` no se reinicia: tras parar se crea otro. */
export function createWorkControl({ build, sweep }: {
  build: (note: (entry: HistoryEntry) => void) => Runner
  /** Limpieza del primer arranque. */
  sweep?: () => Promise<void>
}): WorkControl {
  let runner: Runner | null = null
  let allowed = false
  let paused = false
  let swept = false
  const pending: string[] = []

  const note = (entry: HistoryEntry) => {
    const text = noticeFor(entry)
    if (text) pending.push(text)
  }

  function run() {
    if (runner || paused || !allowed) return
    if (!swept) {
      swept = true
      sweep?.().catch(() => {})
    }
    runner = build(note)
    runner.start()
  }

  async function halt() {
    const current = runner
    runner = null
    await current?.stop()
  }

  return {
    start() {
      allowed = true
      run()
    },
    async pause() {
      paused = true
      await halt()
    },
    resume() {
      paused = false
      run()
    },
    async stop() {
      allowed = false
      await halt()
    },
    status() {
      if (paused) return 'Trabajo pausado en este equipo. /trabajo seguir lo reanuda.'
      if (!runner) return 'Trabajo detenido: empieza al entrar con /entrar.'
      return 'Trabajo activo: este equipo toma sus órdenes «trabajo» (Claude edita; /commit, /push y /ejecutar los hace Kairo). /trabajo pausar lo detiene.'
    },
    busy: () => runner?.busy() ?? false,
    notices: () => pending.splice(0),
  }
}
