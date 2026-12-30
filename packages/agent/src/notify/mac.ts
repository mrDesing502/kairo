/** Notificaciones de macOS con `osascript`. El texto va como argumento, nunca dentro del guion. */
import { runProcess, type Run } from '../openboard/client.js'

const PROGRAM = '/usr/bin/osascript'
const TIMEOUT_MS = 10_000
const SCRIPT = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"',
  'end run',
]
const PASSED_ENV = ['HOME', 'TMPDIR', 'LANG']
const FAILED = 'Avisos: macOS no pudo mostrar la notificación. Los recordatorios siguen saliendo aquí.'

export type Notice = { title: string; body: string }

export type Notifier = {
  /** No espera a que se muestre. */
  show(notice: Notice): void
  /** Los fallos desde la última vez. */
  notices(): string[]
}

const clean = (text: string) => text.replace(/\p{Cc}/gu, ' ')

export function createMacNotifier({
  env = process.env, run = runProcess,
}: { env?: Record<string, string | undefined>; run?: Run } = {}): Notifier {
  const passed = Object.fromEntries(
    PASSED_ENV.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
  ) as Record<string, string>
  let failing = false
  const pending: string[] = []

  async function send({ title, body }: Notice) {
    // El título lo pone Kairo y va antes: así un texto que empieza por «-» no se lee como opción.
    const args = [...SCRIPT.flatMap((line) => ['-e', line]), clean(title), clean(body)]
    const { end, code } = await run(PROGRAM, args, { env: passed, timeoutMs: TIMEOUT_MS })
    const ok = end === 'fin' && code === 0
    if (!ok && !failing) pending.push(FAILED)
    failing = !ok
  }

  return {
    show: (notice) => void send(notice),
    notices: () => pending.splice(0),
  }
}
