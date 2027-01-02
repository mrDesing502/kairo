/** Lo común de los avisos del sistema: lanzar un programa sin esperar y contar los fallos una vez. */
import { runProcess, type Run } from '../openboard/client.js'

const TIMEOUT_MS = 10_000

export type Notice = { title: string; body: string }

export interface Notifier {
  /** No espera a que se muestre. */
  show(notice: Notice): void
  /** Los fallos desde la última vez. */
  notices(): string[]
}

export type NotifierOptions = { env?: Record<string, string | undefined>; run?: Run }

export const clean = (text: string) => text.replace(/\p{Cc}/gu, ' ')

export function createProcessNotifier(
  { program, passedEnv, failed, command }: {
    program: string
    /** Lo único del entorno que recibe el programa: ningún secreto de Kairo. */
    passedEnv: string[]
    failed: string
    command: (notice: Notice) => { args: string[]; input?: string }
  },
  { env = process.env, run = runProcess }: NotifierOptions,
): Notifier {
  const passed = Object.fromEntries(
    passedEnv.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
  ) as Record<string, string>
  let failing = false
  const pending: string[] = []

  async function send(notice: Notice) {
    const { args, input } = command(notice)
    const { end, code } = await run(program, args, { env: passed, timeoutMs: TIMEOUT_MS, input })
    const ok = end === 'fin' && code === 0
    if (!ok && !failing) pending.push(failed)
    failing = !ok
  }

  return {
    show: (notice) => void send(notice),
    notices: () => pending.splice(0),
  }
}
