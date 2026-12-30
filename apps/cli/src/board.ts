/** El tablero de la Mac: una pasada del puente por tic, en segundo plano y nunca dos a la vez. */
import { OpenboardError, type PassResult } from '@kairo/agent'

export type BoardControl = {
  /** `cloud`: solo con sesión. No espera a la pasada. */
  tick(cloud?: { before(): Promise<unknown>; after(): void }): void
  /** La línea de `/estado`. */
  status(): string
  /** Lo que haya pasado desde la última vez. */
  notices(): string[]
  /** Al salir: espera la pasada en curso. */
  stop(): Promise<void>
}

const MISSING = 'No encontré OpenBoard. Instálalo o revisa OPENBOARD_BIN.'

/** `pass` es `null` si OpenBoard no está instalado. */
export function createBoardControl(pass: (() => Promise<PassResult>) | null): BoardControl {
  let running: Promise<void> | null = null
  let stopped = false
  /** El tipo de fallo ya avisado. */
  let failing: string | null = null
  let line = pass ? 'Tablero: todavía sin revisar.' : `Tablero: ${MISSING}`
  const pending: string[] = pass ? [] : [line]

  async function run(step: () => Promise<PassResult>, cloud?: Parameters<BoardControl['tick']>[0]) {
    // Lo anotado en otro equipo debe llegar al tablero; si la nube falla, la pasada sigue.
    await cloud?.before().catch(() => {})
    try {
      const { changed, failed } = await step()
      if (failing !== null) pending.push('Tablero: vuelve a funcionar.')
      failing = null
      const left = failed === 1 ? '1 elemento sin copiar' : `${failed} elementos sin copiar`
      line = failed > 0 ? `Tablero: ${left}; se reintenta.` : 'Tablero: al día.'
      if (changed) cloud?.after()
    } catch (error) {
      // Los mensajes de OpenboardError no llevan títulos ni notas; los demás no se muestran.
      const [kind, message] =
        error instanceof OpenboardError ? [error.code, error.message] : ['otro', 'No pude actualizar el tablero.']
      line = `Tablero: ${message}`
      if (failing !== kind) pending.push(line)
      failing = kind
    }
  }

  return {
    tick(cloud) {
      if (!pass || running || stopped) return
      running = run(pass, cloud).finally(() => {
        running = null
      })
    },
    status: () => line,
    notices: () => pending.splice(0),
    async stop() {
      stopped = true
      await running
    },
  }
}
