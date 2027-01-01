import { parseCommand, type TaskFields } from '@kairo/core'

export type Draft = Partial<TaskFields> & { title: string }
export type Reading = { ok: true; draft: Draft } | { ok: false; message: string }

const MAX_TITLE = 200

/** Órdenes que la app todavía no hace: guardarlas como tarea confundiría. */
const ONLY_COMPUTER: readonly string[] = ['duracion', 'empezar', 'parar', 'llevo', 'planificar', 'dividir']
const NOT_HERE =
  'Cambiar duraciones, medir el tiempo y planificar aún solo se puede en la computadora. Para guardarlo como tarea, escribe «anota» delante.'

function recognized(text: string, now: Date): Draft | null {
  const command = parseCommand(text, now)
  return command.kind === 'crear' ? command.draft : null
}

/**
 * Lo escrito en el campo siempre es una tarea: si no se entiende como encargo, es su título tal cual.
 * `literal`: el usuario quitó la fecha reconocida. `null`: no hay nada escrito.
 */
export function interpret(text: string, now: Date, literal = false): Reading | null {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean === '') return null
  if (!literal && ONLY_COMPUTER.includes(parseCommand(clean, now).kind)) return { ok: false, message: NOT_HERE }
  const draft = literal ? null : (recognized(clean, now) ?? recognized(`Anota ${clean}`, now))
  if (draft) return { ok: true, draft }
  if (clean.length > MAX_TITLE) {
    return {
      ok: false,
      message: `La tarea admite hasta ${MAX_TITLE} caracteres y van ${clean.length}. Acórtala; tu texto sigue aquí.`,
    }
  }
  return { ok: true, draft: { title: clean } }
}
