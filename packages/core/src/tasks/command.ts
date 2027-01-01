import { DESCRIBES, extractDue, startsWithDate } from './dates.js'
import type { TaskFields } from './task.js'
import { findDuration, readDuration } from './duration.js'
import { fold, NUMBER, toNumber, UNSURE } from './text.js'

export type FocusAction = 'pausar' | 'terminar' | 'reanudar' | 'dia_libre'

export type PlanAction = 'repartir' | 'reajustar' | 'proponer'

export type Command =
  | { kind: 'crear'; draft: Partial<TaskFields> & { title: string } }
  | { kind: 'siguiente' }
  | { kind: 'listar'; scope: 'hoy' | 'todas' }
  | { kind: 'completar'; query: string }
  | { kind: 'duracion'; query: string; minutes: number }
  | { kind: 'empezar'; query: string }
  /** Sin nombre, `query` va vacía. */
  | { kind: 'parar'; query: string }
  | { kind: 'llevo' }
  | { kind: 'enfoque'; action: FocusAction }
  /** El plan del día sin comandos. `opus`: la frase pidió ese modelo; solo al proponer. */
  | { kind: 'planificar'; action: PlanAction; opus: boolean }
  | { kind: 'dividir'; query: string; opus: boolean }
  | { kind: 'permiso'; target: string | null; minutes: number; reason: string }
  | { kind: 'avisar'; minutes: number; query: string }
  /** `bare`: la frase es solo «en 10 minutos» o «mañana», y sin un recordatorio reciente no es una orden. */
  | { kind: 'posponer'; delay: Delay; query: string; bare: boolean }
  | { kind: 'desconocido'; text: string }

export type Delay = { minutes: number } | 'manana'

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

const SPAN = `(?:(?<amount>${NUMBER}) (?<unit>minutos?|min|horas?)|(?<half>media hora)|(?<quarter>un cuarto de hora))`
const MAX_SPAN = 1440
/**
 * Una duración al final de la frase, de 1 a 1440 minutos. `mark` es la palabra que la separa del resto
 * («en», «avísame»); sin ella, lo de delante no puede ser parte de la cantidad.
 */
function spanAtEnd(norm: string, mark: string, after = '') {
  const match = new RegExp(`(?<![^\\s,])(?:(?<mark>${mark})[\\s,:]+)?${SPAN}${after}$`).exec(norm)
  const groups = match?.groups
  if (!match || !groups) return null
  const { amount, unit, half, quarter } = groups
  const minutes = half ? 30 : quarter ? 15 : toNumber(amount ?? '') * (unit?.startsWith('hora') ? 60 : 1)
  const head = norm.slice(0, match.index).trimEnd()
  // «1,5 horas»: la coma pegada a la cifra es un decimal.
  const split = /\d[,.]$/.test(norm.slice(0, match.index)) || UNSURE.test(head)
  if (minutes < 1 || minutes > MAX_SPAN || (!groups.mark && split)) return null
  return { minutes, start: match.index, marked: groups.mark !== undefined }
}

/** «…, avísame 15 minutos antes» al final de un encargo. */
function cutEarly(phrase: Phrase): { rest: Phrase; minutes: number } | null {
  const norm = phrase.norm.replace(/[\s.,;:!]+$/, '')
  const span = spanAtEnd(norm, '(?:y )?(?:avisame|recuerdame)|con aviso(?: de)?', ' antes')
  return span && { rest: slice(phrase, 0, span.start), minutes: span.minutes }
}

/** La frase sin signos de apertura, puntuación final ni «por favor». */
function bare(phrase: Phrase): Phrase {
  const start = /^(?:[\s¿¡]|por favor[\s,]+)*/.exec(phrase.norm)?.[0].length ?? 0
  const body = slice(phrase, start)
  return slice(body, 0, body.norm.replace(/(?:[\s.,;:!?]|(?<=[\s,])por favor)+$/, '').length)
}

const SNOOZE = /^(?:pospon(?:er|lo|la)?|aplaza(?:r|lo|la)?)(?![a-z])/
const AGAIN = new RegExp(`^(?<ask>recuerdame(?:lo)?[\\s,]+)?(?:en ${SPAN}|(?<to>para )?manana)$`)
// «a las 3 mañana»: la hora puede ser la del nuevo aviso.
const ENDS_IN_HOUR = new RegExp(`(?:^| )(?:a|para|hasta) las? (?:${NUMBER})(?::\\d\\d| y \\S+)?$`)

/** El retraso al final de «pospón …»; `head` es lo que queda delante. */
function readDelay({ norm }: Phrase): { delay: Delay; start: number } | null {
  const day = /(?<![^\s,])(?:(?<to>para|hasta) )?manana$/.exec(norm)
  const span = day ? null : spanAtEnd(norm, 'en')
  const start = day?.index ?? span?.start
  if (start === undefined) return null
  const head = norm.slice(0, start).replace(/[\s,:;]+$/, '')
  // «la reunión de mañana» describe la tarea, no dice cuándo avisar.
  const marked = day ? day.groups?.to !== undefined : span?.marked
  if ((!marked && DESCRIBES.test(head)) || (day && ENDS_IN_HOUR.test(head))) return null
  return { delay: span ? { minutes: span.minutes } : 'manana', start }
}

function parseSnooze(phrase: Phrase): Command | null {
  // Tiene efectos: una pregunta no es una orden.
  if (/[¿?]/.test(phrase.text)) return null
  const order = bare(phrase)

  const verb = skip(order, SNOOZE)
  if (verb) {
    const found = readDelay(verb.rest)
    if (!found) return null
    const head = slice(verb.rest, 0, verb.rest.norm.slice(0, found.start).replace(/[\s,:;]+$/, '').length)
    const query = head.norm === 'la tarea' ? '' : (skip(head, BEFORE_VERB)?.rest ?? head).text
    return { kind: 'posponer', delay: found.delay, query, bare: false }
  }

  const again = AGAIN.exec(order.norm)
  if (!again?.groups || (!again.groups.ask && again.groups.to)) return null
  let delay: Delay = 'manana'
  if (!order.norm.endsWith('manana')) {
    const span = spanAtEnd(order.norm, 'en')
    if (!span) return null
    delay = { minutes: span.minutes }
  }
  return { kind: 'posponer', delay, query: '', bare: !again.groups.ask }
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

  const early = cutEarly(rest)
  if (early) {
    const found = readTask(early.rest, now)
    // Sin hora no hay de qué avisar antes: se lee como si la frase fuera parte del título.
    if (found && found.dueTime !== null) {
      return { kind: 'crear', draft: { ...found, ...extra, remindBefore: early.minutes } }
    }
  }
  const found = readTask(rest, now)
  return found && { kind: 'crear', draft: { ...found, ...extra } }
}

/** El título, la fecha y la duración de un encargo. `null` si no queda un título. */
function readTask(phrase: Phrase, now: Date) {
  const length = findDuration(phrase.text, phrase.norm)
  if (length) {
    const { cut } = length
    const join = (value: string) =>
      cut ? `${value.slice(0, cut.from).replace(/[\s,;:]+$/, '')}${value.slice(cut.to)}`.trimStart() : value
    const { title: raw, ...when } = extractDue(join(phrase.text), join(phrase.norm), now)
    const title = cleanTitle(raw)
    // Si al quitar la duración no queda nada que hacer, la duración era el título.
    if (title !== null) return { title, ...when, estimateMinutes: length.minutes }
  }
  const { title: raw, ...when } = extractDue(phrase.text, phrase.norm, now)
  const title = cleanTitle(raw)
  return title === null ? null : { title, ...when }
}

/** `null` si no queda un título que guardar. */
function cleanTitle(raw: string): string | null {
  let title = raw.replace(/^[\s,:;.]+|[\s,:;.!]+$/g, '')
  if (!title.includes('¿')) title = title.replace(/\?+$/, '')
  return /[\p{L}\p{N}]/u.test(title) && title.length <= 200 ? title : null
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

const THE_TASK = /^(?:la tarea(?: de)?|de)(?![a-z])/
const CHANGE = /^(?:cambia(?:r|me)?|pon(?:er|le|me)?) la duracion (?:del |de )?(?<query>.+) (?:a|en) (?<span>.+)$/
const START_WORK = /^(?:(?:empiezo|empieza|comienzo)(?: con)?|trabajo en)[\s,:]+(?=\S)/
const STOP_WORK = /^(?:paro|(?:deten|detener|para) la tarea|deja de contar)(?![a-z])/

/** Duración, empezar y parar. `undefined` si la frase no es de estas. */
function parseTimeOrder(order: Phrase): Command | null | undefined {
  const { norm } = order
  const named = (phrase: Phrase) => (skip(phrase, THE_TASK)?.rest ?? phrase)

  const change = CHANGE.exec(norm)?.groups
  if (change) {
    const { query = '', span = '' } = change
    const minutes = readDuration(span)
    if (minutes === null) return null
    const end = norm.length - span.length - (norm.slice(0, -span.length).endsWith(' en ') ? 4 : 3)
    return { kind: 'duracion', query: named(slice(order, end - query.length, end)).text, minutes }
  }

  const start = START_WORK.exec(norm)
  if (start) {
    const query = named(slice(order, start[0].length))
    return query.norm === '' || query.norm === 'con' ? null : { kind: 'empezar', query: query.text }
  }

  const stop = skip(order, STOP_WORK)
  if (!stop) return undefined
  const query = named(stop.rest)
  return new RegExp(`^${FOCUS_PHRASE}$`).test(query.norm) ? null : { kind: 'parar', query: query.text }
}

const MY_DAY = '(?:mi|el) dia(?: de hoy)?'
const WITH_OPUS = /[\s,]+con opus$/
const PLAN_ACTIONS: [PlanAction, RegExp][] = [
  ['repartir', new RegExp(`^(?:organiza|organizar|planea|planear|planifica|planificar) ${MY_DAY}$`)],
  ['reajustar', /^(?:reajusta (?:mi dia|el plan)|me atrase|voy (?:atrasado|atrasada|tarde))$/],
  ['proponer', new RegExp(`^(?:ayudame a planear(?: ${MY_DAY})?|propon(?:me)? un plan)$`)],
]

/** Las frases del planificador. `null` si la frase no es de estas. */
function parsePlanner(order: Phrase): Command | null {
  const asked = WITH_OPUS.exec(order.norm)
  const opus = asked !== null
  const said = asked ? slice(order, 0, asked.index) : order

  const action = PLAN_ACTIONS.find(([, pattern]) => pattern.test(said.norm))?.[0]
  // Repartir y reajustar no usan Claude: con ellas «con Opus» no dice nada.
  if (action) return opus && action !== 'proponer' ? null : { kind: 'planificar', action, opus }

  const divide = skip(said, /^divide(?= )/)
  if (!divide) return null
  const named = skip(divide.rest, THE_TASK)?.rest ?? divide.rest
  const parts = /(?:^|[\s,]+)en partes$/.exec(named.norm)
  const target = parts ? slice(named, 0, parts.index) : named
  // «en partes iguales» pide algo que no se hace.
  return target.norm === '' || /(?:^| )en partes(?![a-z])/.test(target.norm)
    ? null
    : { kind: 'dividir', query: target.text, opus }
}

/** Órdenes que solo valen si son la frase completa. */
function parseOrder(phrase: Phrase): Command | null {
  const order = bare(phrase)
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

  // Solo lee: también vale como pregunta.
  if (/^(?:y )?cuanto (?:tiempo )?llevo$/.test(norm)) return { kind: 'llevo' }

  // Lo que sigue tiene efectos: una pregunta no es una orden.
  if (/[¿?]/.test(phrase.text)) return null

  const planner = parsePlanner(order)
  if (planner) return planner

  const time = parseTimeOrder(order)
  if (time !== undefined) return time

  const focus = FOCUS_ACTIONS.find(([, pattern]) => pattern.test(norm))
  if (focus) return { kind: 'enfoque', action: focus[0] }

  const permit = parsePermit(order)
  if (permit) return permit

  const early = new RegExp(`^avisame ${SPAN} antes(?: (?:de|del) (?<query>.+))?$`).exec(norm)
  if (early) {
    const span = spanAtEnd(norm.slice(0, norm.indexOf(' antes') + ' antes'.length), 'avisame', ' antes')
    if (!span) return null
    const said = early.groups?.query
    const target = said === undefined ? null : slice(order, norm.length - said.length)
    return { kind: 'avisar', minutes: span.minutes, query: target ? (skip(target, BEFORE_VERB)?.rest ?? target).text : '' }
  }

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

  // «recuérdame mañana» como frase completa pospone; con algo detrás, crea.
  const snooze = parseSnooze(phrase)
  const created = snooze ?? parseCreate(phrase, now)
  const command = created === 'sin_activacion' ? parseOrder(phrase) : created
  return command ?? { kind: 'desconocido', text }
}
