import { extractDue, startsWithDate } from './dates.js'
import type { TaskFields } from './task.js'
import { fold, NUMBER, toNumber } from './text.js'

export type FocusAction = 'pausar' | 'terminar' | 'reanudar' | 'dia_libre'

export type Command =
  | { kind: 'crear'; draft: Partial<TaskFields> & { title: string } }
  | { kind: 'siguiente' }
  | { kind: 'listar'; scope: 'hoy' | 'todas' }
  | { kind: 'completar'; query: string }
  | { kind: 'enfoque'; action: FocusAction }
  | { kind: 'permiso'; target: string | null; minutes: number; reason: string }
  | { kind: 'desconocido'; text: string }

const MAX_INPUT = 500
const WAKE = /^(?:(?:oye|hey) )?kairo(?![a-z])[\s,:.]*/
const URGENT = /^urgente(?![a-z])/
const ASSIGNEE = /^para (?:(?<mac>la mac(?: mini)?)|(?<pc>la pc)|(?<telefono>el (?:telefono|celular)))(?![a-z])/
const CREATE =
  /^(?<verb>anota(?:me)?|apunta(?:me)?|recuerdame|agrega(?:me)?|anade|(?:crea )?(?:una )?(?:nueva tarea|tarea nueva)|crea una tarea)(?![a-z])/
const SEPARATOR = /^[\s,:;.]*/
const INFINITIVE = /^\p{L}+(?:ar|er|ir)(?:me|te|se|nos|le|les|lo|la|los|las)*(?![\p{L}])/u

/** Texto original y su versión plegada, con los mismos índices. */
type Phrase = { text: string; norm: string }

const slice = ({ text, norm }: Phrase, start: number, end = text.length): Phrase => ({
  text: text.slice(start, end),
  norm: norm.slice(start, end),
})

function skip(phrase: Phrase, pattern: RegExp): { rest: Phrase; match: RegExpExecArray } | null {
  const match = pattern.exec(phrase.norm)
  if (!match) return null
  const after = slice(phrase, match[0].length)
  return { rest: slice(after, SEPARATOR.exec(after.norm)?.[0].length ?? 0), match }
}

/** «para la PC nueva» habla de la PC, no la asigna: detrás debe venir el encargo o su fecha. */
function namesDevice(before: Phrase, { rest, match }: { rest: Phrase; match: RegExpExecArray }): boolean {
  return (
    /^\s*[,:]/.test(before.norm.slice(match[0].length)) ||
    // Una palabra con mayúscula inicial es un nombre («PC Gamer»), no un verbo.
    (INFINITIVE.test(rest.norm) && !/^\p{Lu}\p{Ll}/u.test(rest.text)) ||
    URGENT.test(rest.norm) ||
    startsWithDate(rest.norm)
  )
}

/** Palabras de activación al inicio («anota», «urgente», «para la Mac»). `null` si no hay una clara. */
function parseCreate(phrase: Phrase, now: Date): Command | 'sin_activacion' | null {
  const extra: Partial<TaskFields> = {}
  let rest = phrase
  let verb: string | undefined
  let marked = false
  let separated = false

  for (;;) {
    const urgent = skip(rest, URGENT)
    const named = urgent ? null : skip(rest, ASSIGNEE)
    const assignee = named && namesDevice(rest, named) ? named : null
    const create = urgent || assignee || verb !== undefined ? null : skip(rest, CREATE)
    const step = urgent ?? assignee ?? create
    if (!step) break
    if (create) verb = create.match.groups?.verb
    else {
      marked = true
      separated ||= /^\s*[,:]/.test(rest.norm.slice(step.match[0].length))
      if (urgent) extra.priority = 1
      else extra.assignee = assignee?.match.groups?.mac ? 'mac' : assignee?.match.groups?.pc ? 'pc' : 'telefono'
    }
    rest = step.rest
  }

  if (verb === undefined) {
    if (!marked) return 'sin_activacion'
    // Sin «anota», «urgente…» o «para la Mac…» solo crean si lo que sigue se entiende como encargo.
    if (/[¿?]/.test(rest.text) || !(separated || INFINITIVE.test(rest.norm))) return null
  }

  rest = skip(rest, /^(?:la |una )?tarea\s*:/)?.rest ?? rest
  // «anota que…» sobra; «anota qué sigue» no.
  if (verb !== undefined && /^que (?!sigue|tengo|hay|hago|me toca)/i.test(rest.text)) {
    rest = skip(rest, /^que(?= )/)?.rest ?? rest
  }

  const due = extractDue(rest.text, rest.norm, now)
  let title = due.title.replace(/^[\s,:;.]+|[\s,:;.!]+$/g, '')
  if (!title.includes('¿')) title = title.replace(/\?+$/, '')
  if (!/[\p{L}\p{N}]/u.test(title) || title.length > 200) return null
  return { kind: 'crear', draft: { title, dueOn: due.dueOn, dueTime: due.dueTime, ...extra } }
}

const FOCUS = '(?:el )?(?:enfoque|bloqueo|pomodoro)'
const FOCUS_PHRASE = `${FOCUS}(?: por hoy)?`
const FOCUS_ACTIONS: [FocusAction, RegExp][] = [
  ['pausar', new RegExp(`^(?:pausa|pausar) ${FOCUS}$`)],
  ['terminar', new RegExp(`^(?:ya )?(?:termina|terminar|termine|finaliza|finalizar|quita|desactiva)(?: con)? ${FOCUS_PHRASE}$`)],
  ['reanudar', new RegExp(`^(?:reanuda|reanudar|continua|continuar)(?: con)? ${FOCUS}$`)],
  ['dia_libre', /^(?:(?:hoy es|marca hoy como) )?(?:(?:un|mi) )?dia libre$/],
]

const TARGET =
  'youtube|instagram|facebook|tiktok|twitter|whatsapp|telegram|snapchat|discord|reddit|netflix|twitch|steam' +
  '|redes sociales|redes|juegos'
const DURATION = `(?:(?<amount>${NUMBER}) minutos?|(?<half>media hora)|(?<quarter>un cuarto de hora)|(?<hour>una hora))`
const REASON = '(?:,? para (?<reason>.+))?'
const PERMITS = [
  new RegExp(
    `^(?<verb>dame|regalame|necesito) (?:un permiso de |unos )?${DURATION}(?: mas)?(?: (?:de|en) (?<target>${TARGET}))?${REASON}$`,
  ),
  new RegExp(`^(?:dame|necesito) (?<target>${TARGET})(?: ${DURATION})?${REASON}$`),
]
const DEFAULT_MINUTES = 15
const MAX_MINUTES = 60

function parsePermit({ text, norm }: Phrase): Command | null {
  for (const pattern of PERMITS) {
    const match = pattern.exec(norm)
    const groups = match?.groups
    if (!match || !groups) continue
    const { amount, half, quarter, hour, target, reason, verb } = groups
    // «Necesito 30 minutos para terminar el informe» habla de tiempo de trabajo, no de un permiso.
    if (verb === 'necesito' && target === undefined && reason !== undefined) return null

    let minutes = DEFAULT_MINUTES
    if (amount !== undefined) minutes = toNumber(amount)
    else if (half !== undefined) minutes = 30
    else if (quarter !== undefined) minutes = 15
    else if (hour !== undefined) minutes = 60
    if (minutes < 1) return null

    return {
      kind: 'permiso',
      target: target ?? null,
      minutes: Math.min(minutes, MAX_MINUTES),
      // El motivo es lo último de la frase: se toma del texto original para conservar mayúsculas y tildes.
      reason: reason === undefined ? '' : text.slice(text.length - reason.length),
    }
  }
  return null
}

const BEFORE_VERB = /^(?:la tarea(?: de)?[:,]? |de )(?=\p{L}+(?:ar|er|ir)(?:me|te|se|nos|le|les|lo|la|los|las)*(?!\p{L}))/u

/** Órdenes que solo valen si son la frase completa. */
function parseOrder(phrase: Phrase): Command | null {
  const start = /^(?:[\s¿¡]|por favor[\s,]+)*/.exec(phrase.norm)?.[0].length ?? 0
  const body = slice(phrase, start)
  const end = body.norm.replace(/(?:[\s.,;:!?]|(?<=[\s,])por favor)+$/, '').length
  const order = slice(body, 0, end)
  const { norm } = order

  if (/^(?:y )?(?:que sigue(?: ahora)?|que es lo que sigue|que hago ahora|que me toca(?: ahora)?)$/.test(norm)) {
    return { kind: 'siguiente' }
  }
  if (/^que (?:tareas )?(?:tengo|hay|me queda)(?: pendiente)? (?:para )?hoy$/.test(norm)) {
    return { kind: 'listar', scope: 'hoy' }
  }
  if (/^(?:que (?:tareas )?tengo(?: pendientes?)?|(?:muestra(?:me)?|lista(?:me)?|ver) (?:todas )?(?:mis|las) tareas|todas (?:mis|las) tareas|mis tareas)$/.test(norm)) {
    return { kind: 'listar', scope: 'todas' }
  }

  // Lo que sigue tiene efectos: una pregunta no es una orden.
  if (/[¿?]/.test(phrase.text)) return null

  const focus = FOCUS_ACTIONS.find(([, pattern]) => pattern.test(norm))
  if (focus) return { kind: 'enfoque', action: focus[0] }

  const permit = parsePermit(order)
  if (permit) return permit

  const done = /^(?:(?:ya )?(?:termine|complete)(?: con)?|ya hice|completa la tarea|marca como (?:hecha|completada|lista)(?: la tarea)?)[\s,:]+(?=\S)/.exec(norm)
  if (!done) return null
  const after = slice(order, done[0].length)
  // «la tarea de pagar el hosting» → «pagar el hosting»; «la tarea de matemáticas» se deja entera.
  const query = skip(after, BEFORE_VERB)?.rest ?? after
  return new RegExp(`^${FOCUS_PHRASE}$`).test(query.norm) ? null : { kind: 'completar', query: query.text }
}

/** Interpreta una orden dictada o escrita. Ante la duda devuelve `desconocido`, sin adivinar. */
export function parseCommand(text: string, now: Date): Command {
  // El tope evita que un texto enorme haga lentas las búsquedas.
  if (text.length > MAX_INPUT) return { kind: 'desconocido', text }
  const clean = text.normalize('NFC').replace(/\s+/g, ' ').trim()
  const whole: Phrase = { text: clean, norm: fold(clean) }
  const awake = skip(whole, WAKE)?.rest ?? whole
  const phrase = skip(awake, /^por favor(?![a-z])/)?.rest ?? awake

  const created = parseCreate(phrase, now)
  const command = created === 'sin_activacion' ? parseOrder(phrase) : created
  return command ?? { kind: 'desconocido', text }
}
