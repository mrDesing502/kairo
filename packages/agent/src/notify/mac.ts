/** Notificaciones de macOS con `osascript`. El texto va como argumento, nunca dentro del guion. */
import { clean, ProcessNotifier, type Notice, type NotifierOptions } from './notifier.js'

const SCRIPT = [
  'on run argv',
  'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"',
  'end run',
]

export class MacNotifier extends ProcessNotifier {
  constructor(options: NotifierOptions = {}) {
    super(
      {
        program: '/usr/bin/osascript',
        passedEnv: ['HOME', 'TMPDIR', 'LANG'],
        failed: 'Avisos: macOS no pudo mostrar la notificación. Los recordatorios siguen saliendo aquí.',
      },
      options,
    )
  }

  // El título lo pone Kairo y va antes: así un texto que empieza por «-» no se lee como opción.
  protected command({ title, body }: Notice) {
    return { args: [...SCRIPT.flatMap((line) => ['-e', line]), clean(title), clean(body)] }
  }
}
