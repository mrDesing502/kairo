import {
  parseCommand,
  readCodeOrder,
  readFlowPhrase,
  readMemoryPhrase,
  readRoutineRequest,
  type TaskFields,
} from '@kairo/core'

export type Draft = Partial<TaskFields> & { title: string }
export type Reading = { ok: true; draft: Draft } | { ok: false; message: string }

const MAX_TITLE = 200

/** Órdenes que la app todavía no hace: guardarlas como tarea confundiría. */
const ONLY_COMPUTER: readonly string[] = ['duracion', 'empezar', 'parar', 'llevo', 'planificar', 'dividir']
const NOT_HERE =
  'Cambiar duraciones, medir el tiempo y planificar aún solo se puede en la computadora. Para guardarlo como tarea, escribe «anota» delante.'

const ROUTINES = 'Las rutinas solo van en la computadora. Para guardarlo como tarea, escribe «anota» delante.'

const MEMORY = 'La memoria de Boost IA solo va en la computadora. Para guardarlo como tarea, escribe «anota» delante.'

const PROJECT_WORK =
  'Trabajar en un proyecto solo va en la terminal de la computadora. Para guardarlo como tarea, escribe «anota» delante.'

/**
 * Las frases del flujo de trabajo. Aquí no se sabe qué proyectos hay: «en la tarde, …», «en 2 horas, …»
 * o algo con fecha siguen siendo tareas.
 */
function asksForProjectWork(text: string, now: Date): boolean {
  if (readFlowPhrase(text)) return true
  const order = readCodeOrder(text)
  if (!order || /^(?:\d|(?:el|la|los|las|un|una|unos|unas|este|esta)\s)/i.test(order.project)) return false
  const command = parseCommand(text, now)
  return command.kind === 'desconocido'
}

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
  if (!literal && readMemoryPhrase(clean)) return { ok: false, message: MEMORY }
  if (!literal && (readRoutineRequest(clean) || parseCommand(clean, now).kind === 'rutina')) return { ok: false, message: ROUTINES }
  if (!literal && ONLY_COMPUTER.includes(parseCommand(clean, now).kind)) return { ok: false, message: NOT_HERE }
  if (!literal && asksForProjectWork(clean, now)) return { ok: false, message: PROJECT_WORK }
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
