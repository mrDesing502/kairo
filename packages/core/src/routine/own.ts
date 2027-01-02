/** Las rutinas propias: qué pide una frase y qué pasos se admiten. Solo lee; guardar y ejecutar es de cada app. */
import { parseCommand } from '../tasks/command.js'
import { readDuration } from '../tasks/duration.js'
import { readCodeOrder, readFlowPhrase } from '../tasks/flow-phrases.js'
import { readMemoryPhrase } from '../tasks/memory-phrases.js'
import { fold } from '../tasks/text.js'
import { bare, slice, stripWake } from '../tasks/wake.js'

export type RoutineRequest =
  | { kind: 'crear'; name: string; definition: string }
  | { kind: 'listar' }
  | { kind: 'borrar'; name: string }
  | { kind: 'dejar' }

export type StepSplit = { ok: true; steps: string[] } | { ok: false; step: string }

const MIN_NAME = 2
const MAX_NAME = 60

/** Los únicos comandos que puede llevar una rutina. Lo que no está aquí, no se permite. */
const COMMANDS: readonly string[] = [
  '/iniciar-dia', '/cierre', '/prioridades', '/plan', '/plan reajustar', '/plan proponer',
  '/clima', '/sugerencias', '/lista', '/enfoque', '/enfoque aceptar', '/sync',
]

/** La línea sin «Kairo» ni «por favor» delante. */
function awake(line: string) {
  const text = line.normalize('NFC').replace(/\s+/g, ' ').trim()
  return stripWake({ text, norm: fold(text) })
}

/** El nombre como se compara: sin tildes, mayúsculas, puntuación, «Kairo» ni «por favor». */
export function routineKey(line: string): string {
  return bare(awake(line)).norm
}

/** Crear, listar, borrar o dejar una rutina. `null` si la línea es otra cosa. */
export function readRoutineRequest(line: string): RoutineRequest | null {
  const phrase = awake(line)
  const create = /^(?:cuando (?:diga|digo)|cada vez que diga)(?![a-z])[\s,]*([^:]*):/.exec(phrase.norm)
  if (create) {
    const name = create[0].length - 1 - (create[1] ?? '').length
    return {
      kind: 'crear',
      name: bare(stripWake(slice(phrase, name, create[0].length - 1))).text,
      definition: phrase.text.slice(create[0].length).trim(),
    }
  }
  const order = bare(phrase)
  if (order.norm === 'mis rutinas') return { kind: 'listar' }
  // Lo que sigue tiene efectos: una pregunta no es una orden.
  if (/[¿?]/.test(phrase.text)) return null
  if (/^(?:deja|cancela) la rutina$/.test(order.norm)) return { kind: 'dejar' }
  const remove = /^borra la rutina /.exec(order.norm)
  return remove ? { kind: 'borrar', name: order.text.slice(remove[0].length) } : null
}

/** Lo que nunca es un paso, ni suelto ni unido a otro. */
function forbidden(step: string, now: Date): boolean {
  if (step.startsWith('/')) return !COMMANDS.includes(step.replace(/\s+/g, ' ').toLowerCase())
  if (readCodeOrder(step) || readFlowPhrase(step) || readRoutineRequest(step) || readMemoryPhrase(step)) return true
  const command = parseCommand(step, now)
  return (command.kind === 'planificar' || command.kind === 'dividir') && command.opus
}

/** Lista cerrada: se comprueba al crear y otra vez justo antes de ejecutar. */
export function isRoutineStep(text: string, now: Date): boolean {
  const step = text.trim()
  if (step === '' || forbidden(step, now)) return false
  if (step.startsWith('/')) return true
  const command = parseCommand(step, now)
  switch (command.kind) {
    case 'desconocido':
      return false
    // «mañana» o «en 10 minutos» a secas dependen del último recordatorio.
    case 'posponer':
      return !command.bare
    // «avísame 15 minutos antes» a secas es la cola del paso anterior.
    case 'avisar':
      return command.query !== ''
    default:
      return true
  }
}

// Las comas entre dos cifras son decimales. El separador se captura para no perder palabras al unir.
const SEPARATORS = /(\s*(?:(?<!\d),|,(?!\d))\s*(?:(?:y\s+)?luego(?![\p{L}])[\s,]*)?|\s+(?:y\s+)?luego(?![\p{L}])[\s,]*)/iu

/** Con «;» se parte solo por «;»; si no, por comas y «luego», uniendo lo que no es un paso por sí solo. */
export function splitRoutineSteps(definition: string, now: Date): StepSplit {
  if (definition.includes(';')) {
    const steps = definition.split(';').map((step) => step.trim()).filter(Boolean)
    const bad = steps.find((step) => !isRoutineStep(step, now))
    return bad === undefined ? { ok: true, steps } : { ok: false, step: bad }
  }
  const parts = definition.split(SEPARATORS)
  const steps: string[] = []
  for (let index = 0; index < parts.length; index += 2) {
    const piece = (parts[index] ?? '').trim()
    if (piece === '') continue
    if (isRoutineStep(piece, now)) {
      steps.push(piece)
      continue
    }
    const previous = steps.at(-1)
    const separator = parts[index - 1] ?? ', '
    const joined = previous === undefined ? '' : `${previous}${separator}${piece}`
    if (forbidden(piece, now) || !isRoutineStep(joined, now)) return { ok: false, step: piece }
    steps[steps.length - 1] = joined
  }
  return { ok: true, steps }
}

/** Un nombre que Kairo no entienda ya como otra cosa ni sirva para contestar una pregunta. */
export function isValidRoutineName(name: string, now: Date): boolean {
  const key = routineKey(name)
  if (name.length < MIN_NAME || name.length > MAX_NAME || name.startsWith('/') || !/\p{L}/u.test(key)) return false
  if (/^(?:s|si|n|no|no se)$/.test(key) || readDuration(key) !== null) return false
  if (readCodeOrder(name) || readFlowPhrase(name) || readRoutineRequest(name) || readMemoryPhrase(name)) return false
  return parseCommand(name, now).kind === 'desconocido'
}
