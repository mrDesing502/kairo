import * as es from 'chrono-node/es'
import type { Repeat } from './task.js'
import { NUMBER, toNumber } from './text.js'

/** America/Guatemala: UTC-6 todo el año, sin horario de verano. */
const OFFSET_MINUTES = -360

export type Due = { title: string; dueOn: string | null; dueTime: string | null; repeat?: Repeat }

type Period = 'manana' | 'madrugada' | 'tarde' | 'noche' | 'am' | 'pm'
/** `said` es la hora como se dijo; `period`, la franja pegada a la hora. */
type Time = { hour: number; minute: number; said: number; period?: Period }
/** `weekday` y `day` fijan la fecha por sí solos. */
type Every = { every: Repeat['every']; weekday?: string; day?: number }
/** `monthDay`: el día del mes que se dijo. */
type Found = { date?: string; time?: Time; franja?: Period; weekly?: boolean; monthDay?: number; repeat?: Every }

const WEEKDAY = 'lunes|martes|miercoles|jueves|viernes|sabado|domingo'
const MONTH = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre'
const TIME =
  `(?:a las? (?<hour>${NUMBER})(?::(?<minute>\\d\\d)| y (?<part>media|cuarto|${NUMBER}))?(?: (?:horas|hrs))?` +
  `(?: (?:de|en|por) la (?<period>manana|tarde|noche|madrugada)| ?(?<half>[ap])\\.? ?m\\.?| del (?<midday>mediodia))?` +
  `|(?:al|a) (?<noon>mediodia))`
const FRANJA = '(?:por|en) la (?<franja>manana|tarde|noche)'
const REPEAT =
  `(?:cada (?<every>dia|semana|mes)|(?<daily>todos los dias)|(?<weeks>todas las semanas)|(?<months>todos los meses)|cada (?<single>${WEEKDAY})` +
  `|todos los (?<plural>lunes|martes|miercoles|jueves|viernes|sabados|domingos)|el (?<monthly>\\d{1,2}) de cada mes)`
const DATE =
  `(?:(?:(?:para|antes de) )?(?<day>pasado manana|manana|hoy)` +
  `|(?:para )?esta (?<today>manana|tarde|noche)` +
  `|en (?<count>${NUMBER}) (?<unit>dias?|semanas?)` +
  `|(?:(?:para|antes de) el |antes del |el |este )(?:(?<next>proximo )?(?<weekday>${WEEKDAY})` +
  `|(?<monthDay>\\d{1,2} de (?:${MONTH})(?: de \\d{4})?)|(?<dayOfMonth>\\d{1,2}))` +
  `|(?:para )?(?<bare>${WEEKDAY}))`
// Tras estas palabras la fecha describe algo («el informe del lunes», «cada viernes») y se queda en el título.
export const DESCRIBES = /(?:^| )(?:de|del|la|las|los|lo|un|una|en|sobre|con|por|a|y|o|que|desde|hasta|cada|pasado|ultimo)$/

// Cualquier repetición que quede en el título no se entendió: no se le pone fecha ni se recorta.
const WEEKDAYS = 'lunes|martes|miercoles|jueves|viernes|sabados?|domingos?'
const PERIODS = 'dias?|semanas?|mes(?:es)?|anos?|quincenas?|horas?|minutos?|bimestres?|trimestres?|semestres?|mananas?|tardes?|noches?'
const UNREAD_REPEAT = new RegExp(
  `(?<![\\p{L}\\d])(?:cada (?:\\d+|(?:(?:${NUMBER}|otro|primer|segundo|tercer|ultimo) )?(?:${PERIODS}|${WEEKDAYS}|fin(?:es)? de semana))` +
    `|todos los (?:(?:\\d+|${NUMBER}) )?(?:dias|meses|anos|fines de semana|${WEEKDAYS})` +
    `|todas las (?:semanas|quincenas|mananas|tardes|noches)` +
    `|los (?:lunes|martes|miercoles|jueves|viernes|sabados|domingos|fines de semana)` +
    `|(?:${WEEKDAYS}) a (?:${WEEKDAYS})` +
    `|a diario|(?:diaria|semanal|quincenal|mensual|anual)mente)(?![\\p{L}\\d])`,
  'u',
)

// «la reunión del lunes a las 3»: la hora es de lo descrito, no de la tarea.
const DESCRIBED_DATE = new RegExp(
  `(?:^| )(?:de|del|la|los|cada|pasado) (?:${WEEKDAY}|manana|hoy|\\d{1,2} de (?:${MONTH}))$`,
)

// Un día de la semana sin artículo puede ser parte de un nombre («Santo Domingo»).
const NAMES_DAY = /(?:^| )(?:santo|san|santa|el|este|proximo|otro|doctor|doctora|don|dona|senor|senora|calle|hotel|black|buen|feliz)$/
// Quien habla del pasado no está poniendo una fecha («el cobro que hicieron el lunes»).
export const PAST =
  /(?<!\p{L})(?:\p{L}+(?:aron|ieron)|\p{L}{2,}ó|fue|fui|hizo|hice|hicimos|fuimos|dijo|dije|vino|puso|tuvo|estuvo|pude|pudo|trajo|que (?:(?:me|te|se|le|les|nos|lo|la|los|las|yo) )*\p{L}+(?:é|aste|iste))(?!\p{L})/u
const DATE_WORD = new RegExp(
  `(?<![\\p{L}\\d])(?:pasado manana|manana|hoy|ayer|anteayer|anoche|${WEEKDAY}|\\d{1,2} de (?:${MONTH})|el \\d{1,2}` +
    `|en (?:${NUMBER}) (?:dias?|semanas?)|proxima semana|semana que viene|fin de semana)(?![\\p{L}\\d])`,
  'gu',
)

const START = '(?<![^\\s,])'
// La repetición antes que la fecha: «el 5 de cada mes» no es solo «el 5».
const SOURCES = [TIME, FRANJA, REPEAT, DATE]
const KIND = { franja: 1, repeat: 2, date: 3 }
const END_PATTERNS = SOURCES.map((source) => new RegExp(`${START}${source}$`))
const BEGIN_PATTERNS = SOURCES.map((source) => new RegExp(`^${source}(?=[\\s,])`))

const pad = (value: number) => String(value).padStart(2, '0')
const isoDay = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/** Fecha y hora del reloj de Guatemala, sin depender de la zona de la máquina. */
export function wallClock(now: Date): { date: string; time: string } {
  const iso = new Date(now.getTime() + OFFSET_MINUTES * 60_000).toISOString()
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) }
}

/** Instante (ms) en que empieza el día en Guatemala. */
export const startOfDay = (day: string): number => Date.parse(`${day}T00:00:00Z`) - OFFSET_MINUTES * 60_000

/** Día de la semana o del mes, siempre hacia adelante. `null` si no existe (30 de febrero). */
function calendarDay(phrase: string, now: Date): string | null {
  const [result] = es.parse(phrase, { instant: now, timezone: OFFSET_MINUTES }, { forwardDate: true })
  const year = result?.start.get('year')
  const month = result?.start.get('month')
  const day = result?.start.get('day')
  if (year == null || month == null || day == null) return null
  const said = /^\d+/.exec(phrase)?.[0]
  if (said !== undefined && Number(said) !== day) return null
  const date = isoDay(year, month, day)
  return Number.isNaN(Date.parse(date)) || addDays(date, 0) !== date ? null : date
}

/** El próximo día con ese número; `null` si ningún mes lo tiene. */
function dayOfMonth(day: number, today: string): string | null {
  const year = Number(today.slice(0, 4))
  const month = Number(today.slice(5, 7)) - 1
  for (let ahead = 0; ahead <= 12; ahead += 1) {
    const date = new Date(Date.UTC(year, month + ahead, day))
    const iso = date.toISOString().slice(0, 10)
    if (date.getUTCDate() === day && iso >= today) return iso
  }
  return null
}

function readDate(groups: Record<string, string | undefined>, now: Date): Found | null {
  const today = wallClock(now).date
  if (groups.today !== undefined) return { date: today, franja: groups.today as Period }
  if (groups.day !== undefined) {
    const offset = groups.day === 'hoy' ? 0 : groups.day === 'manana' ? 1 : 2
    return { date: addDays(today, offset) }
  }
  if (groups.count !== undefined) {
    return { date: addDays(today, toNumber(groups.count) * (groups.unit?.startsWith('semana') ? 7 : 1)) }
  }
  if (groups.bare !== undefined) {
    const date = calendarDay(groups.bare, now)
    return date === null ? null : { date, weekly: true }
  }
  if (groups.dayOfMonth !== undefined) {
    const date = dayOfMonth(Number(groups.dayOfMonth), today)
    return date === null ? null : { date, monthDay: Number(groups.dayOfMonth) }
  }
  if (groups.weekday !== undefined) {
    const date = calendarDay(groups.weekday, now)
    if (date === null) return null
    return { date: groups.next !== undefined && date === today ? addDays(date, 7) : date, weekly: true }
  }
  const date = calendarDay(groups.monthDay ?? '', now)
  return date === null ? null : { date, monthDay: Number(date.slice(8)) }
}

function readRepeat(groups: Record<string, string | undefined>): Found | null {
  if (groups.monthly !== undefined) {
    const day = Number(groups.monthly)
    return day >= 1 && day <= 31 ? { repeat: { every: 'mes', day } } : null
  }
  if (groups.every !== undefined) return { repeat: { every: groups.every as Repeat['every'] } }
  if (groups.daily !== undefined) return { repeat: { every: 'dia' } }
  if (groups.weeks !== undefined) return { repeat: { every: 'semana' } }
  if (groups.months !== undefined) return { repeat: { every: 'mes' } }
  // «sabados» → «sabado»; «lunes» se queda.
  const weekday = groups.single ?? groups.plural?.replace(/os$/, 'o')
  return { repeat: { every: 'semana', weekday } }
}

/** Sin indicación, de 1 a 6 es de la tarde y de 7 a 12 se deja como se dice. */
function readTime(groups: Record<string, string | undefined>): Found | null {
  if (groups.noon !== undefined) return { time: { hour: 12, minute: 0, said: 12, period: 'pm' } }
  const said = toNumber(groups.hour ?? '')
  const { part } = groups
  const minute =
    part === 'media' ? 30 : part === 'cuarto' ? 15 : part !== undefined ? toNumber(part) : Number(groups.minute ?? 0)
  // «a las 3 y 4» puede ser dos horas distintas.
  if (said > 23 || minute > 59 || (part !== undefined && minute < 5)) return null

  let hour = said
  const spoken = groups.midday === undefined ? groups.period : 'pm'
  const period = (groups.half === undefined ? spoken : `${groups.half}m`) as Period | undefined
  if (groups.midday !== undefined && said !== 12) return null
  if (period === undefined) {
    if (hour >= 1 && hour <= 6) hour += 12
  } else if (period === 'tarde' || period === 'pm') {
    if (hour < 12) hour += 12
  } else if (period === 'noche') {
    // «12 de la noche» o «la 1 de la noche» no dicen de qué día son.
    if (hour < 6 || hour === 12) return null
    if (hour < 12) hour += 12
  } else if (hour > 12 || (period === 'am' && hour === 12)) {
    return null
  }
  return { time: { hour, minute, said, period } }
}

function readMatch(kind: number, match: RegExpExecArray, now: Date): Found | null {
  const groups = match.groups ?? {}
  if (kind === 0) return readTime(groups)
  if (kind === KIND.franja) return { franja: groups.franja as Period }
  if (kind === KIND.repeat) return readRepeat(groups)
  return readDate(groups, now)
}

/** «a las 8 … por la noche»: la franja dicha aparte también decide la hora. `null` si se contradicen. */
function applyFranja({ said, hour, minute, period }: Time, franja: Period | undefined) {
  const time = { hour, minute }
  if (franja === undefined) return time
  if (period !== undefined) {
    const fits = franja === 'manana' ? hour <= 12 : hour >= (franja === 'noche' ? 18 : 12)
    return fits ? time : null
  }
  if (franja === 'manana') return said <= 12 ? { hour: said, minute } : null
  if (franja === 'tarde') return { hour: said < 12 ? said + 12 : said, minute }
  if (said >= 6 && said <= 11) return { hour: said + 12, minute }
  return said >= 18 ? { hour: said, minute } : null
}

function toDue(title: string, found: Found, now: Date): Due | null {
  const current = wallClock(now)
  const time = found.time && applyFranja(found.time, found.franja)
  if (time === null) return null
  const dueTime = time ? `${pad(time.hour)}:${pad(time.minute)}` : null
  let { date, weekly, monthDay } = found
  const { repeat } = found
  if (repeat?.weekday !== undefined || repeat?.day !== undefined) {
    // «cada lunes el 5» son dos fechas.
    if (date !== undefined) return null
    weekly = repeat.weekday !== undefined
    monthDay = repeat.day
    const first = weekly ? calendarDay(repeat.weekday ?? '', now) : dayOfMonth(repeat.day ?? 0, current.date)
    if (first === null) return null
    date = first
  }
  let dueOn = date ?? null
  if (dueTime !== null) {
    const passed = (date: string) => date === current.date && dueTime <= current.time
    if (dueOn === null) dueOn = passed(current.date) ? addDays(current.date, 1) : current.date
    // «el domingo a las 8», dicho un domingo a las 10, es el domingo que viene.
    else if (weekly && passed(dueOn)) dueOn = addDays(dueOn, 7)
    else if (repeat?.every === 'mes' && monthDay !== undefined && passed(dueOn)) {
      dueOn = dayOfMonth(monthDay, addDays(current.date, 1))
      if (dueOn === null) return null
    }
  }
  if (!repeat) return { title, dueOn, dueTime }
  dueOn ??= current.date
  const { every } = repeat
  return {
    title,
    dueOn,
    dueTime,
    repeat: every === 'mes' ? { every, day: monthDay ?? Number(dueOn.slice(8)) } : { every },
  }
}

type Cut = { found: Found; start: number; end: number }

/**
 * Lee expresiones de fecha, hora y franja desde un extremo del texto, una de cada una como máximo.
 * `null`: hay algo que parece fecha u hora pero no se puede leer sin adivinar, y no se toca nada.
 */
function scan(title: string, norm: string, from: 'start' | 'end', now: Date): Cut | null {
  let start = 0
  let end = norm.replace(/[\s.,;:!]+$/, '').length
  let cursor = from === 'end' ? end : 0
  const found: Found = {}
  const used = new Set<number>()

  for (;;) {
    let matched = false
    for (const [kind, pattern] of (from === 'end' ? END_PATTERNS : BEGIN_PATTERNS).entries()) {
      if (used.has(kind)) continue
      const rest = from === 'end' ? norm.slice(0, cursor) : norm.slice(cursor)
      const match = pattern.exec(rest)
      if (!match) continue
      if (match.groups?.bare !== undefined) {
        const before = norm.slice(0, match.index).replace(/[\s,]+$/, '')
        const capitalized = /^(?:para )?\p{Lu}\p{Ll}/u.test(title.slice(match.index))
        if (before === '' || capitalized || DESCRIBES.test(before) || NAMES_DAY.test(before)) continue
      }
      if (kind === KIND.repeat && from === 'end') {
        // «el informe de cada viernes» describe: no es una repetición.
        if (DESCRIBES.test(norm.slice(0, match.index).replace(/[\s,]+$/, ''))) continue
      }
      const value = readMatch(kind, match, now)
      if (value === null) return null

      if (from === 'end') {
        cursor = norm.slice(0, match.index).replace(/[\s,]+$/, '').length
        if (kind === KIND.date && DESCRIBES.test(norm.slice(0, cursor))) return null
      } else {
        cursor = norm.length - rest.slice(match[0].length).replace(/^[\s,]+/, '').length
      }
      Object.assign(found, value, { franja: found.franja ?? value.franja })
      used.add(kind)
      // Una franja sola («correr por la mañana») no es una fecha: no corta nada.
      // Al principio sí entra en el corte si sigue a una fecha («mañana por la tarde llamar»).
      if (kind !== KIND.franja) {
        if (from === 'end') end = cursor
        else start = cursor
      } else if (from === 'start' && hasDue({ found, start, end })) {
        start = cursor
      }
      matched = true
      break
    }
    if (matched) continue
    const described = from === 'end' && found.date === undefined && DESCRIBED_DATE.test(norm.slice(0, end))
    return described && found.time !== undefined ? null : { found, start, end }
  }
}

const hasDue = ({ found }: Cut) => found.date !== undefined || found.time !== undefined || found.repeat !== undefined

/**
 * ¿Queda en medio una palabra de fecha que no se puede resolver? Con fecha ya leída, las que describen
 * algo («lo del lunes») no cuentan; solo con hora, cualquiera puede ser su día.
 */
function hasLooseDate(middle: string, dated: boolean): boolean {
  const text = middle.replace(/(?:por|en|de) la manana/g, (words) => ' '.repeat(words.length))
  return [...text.matchAll(DATE_WORD)].some(
    (match) => !dated || !DESCRIBES.test(text.slice(0, match.index).trimEnd()),
  )
}

/** Al principio solo vale si después viene un verbo en infinitivo, «que» o una coma. */
function leads(norm: string, cut: Cut): boolean {
  if (!hasDue(cut)) return false
  if (norm.slice(0, cut.start).trimEnd().endsWith(',')) return true
  return /^(?:que |\p{L}+(?:ar|er|ir)(?:me|te|se|nos|le|les|lo|la|los|las)*(?!\p{L}))/u.test(norm.slice(cut.start))
}

/**
 * Separa la fecha y la hora del título: se buscan al final y al principio, y se combinan. Ante dos
 * fechas, dos horas o una fecha suelta en medio, el título queda completo: una fecha equivocada es peor
 * que ninguna.
 */
export function extractDue(title: string, norm: string, now: Date): Due {
  const whole: Due = { title, dueOn: null, dueTime: null }
  if (PAST.test(title.toLowerCase())) return whole

  const last = scan(title, norm, 'end', now)
  if (!last) return whole
  const tail = hasDue(last) ? last : null
  const head = norm.slice(0, tail?.end ?? norm.length)
  const first = scan(title, head, 'start', now)
  if (!first) return whole
  const lead = leads(head, first) ? first : null

  if (!tail && !lead) return whole
  if ((tail?.found.date && lead?.found.date) || (tail?.found.time && lead?.found.time)) return whole
  if (tail?.found.repeat && lead?.found.repeat) return whole

  const found: Found = { ...lead?.found, ...tail?.found, franja: tail?.found.franja ?? lead?.found.franja }
  const from = lead?.start ?? 0
  const to = head.length
  const middle = norm.slice(from, to)
  if (UNREAD_REPEAT.test(middle)) return whole
  if (hasLooseDate(middle, found.date !== undefined || found.repeat !== undefined)) return whole
  return toDue(title.slice(from, to), found, now) ?? whole
}

/** Si el texto empieza con una fecha, una hora o una franja. */
export const startsWithDate = (norm: string) => BEGIN_PATTERNS.some((pattern) => pattern.test(norm))

/** Si lo que sigue son solo fechas, horas, franjas o repeticiones (o nada). */
export function onlyDates(norm: string): boolean {
  let rest = `${norm.replace(/[\s.,;:!]+$/, '')} `
  for (;;) {
    rest = rest.replace(/^[\s,]+/, '')
    if (rest === '') return true
    const match = BEGIN_PATTERNS.map((pattern) => pattern.exec(rest)).find((found) => found !== null)
    if (!match) return false
    rest = rest.slice(match[0].length)
  }
}
