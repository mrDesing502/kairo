import * as es from 'chrono-node/es'
import { NUMBER, toNumber } from './text.js'

/** America/Guatemala: UTC-6 todo el año, sin horario de verano. */
const OFFSET_MINUTES = -360

export type Due = { title: string; dueOn: string | null; dueTime: string | null }

type Period = 'manana' | 'madrugada' | 'tarde' | 'noche' | 'am' | 'pm'
type Found = { date?: string; time?: { hour: number; minute: number }; franja?: Period; weekly?: boolean }

const WEEKDAY = 'lunes|martes|miercoles|jueves|viernes|sabado|domingo'
const MONTH = 'enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre'
const TIME =
  `(?:a las? (?<hour>${NUMBER})(?::(?<minute>\\d\\d)| y (?<part>media|cuarto))?` +
  `(?: (?:(?:de|en|por) la (?<period>manana|tarde|noche|madrugada)|(?<half>[ap])\\.? ?m\\.?))?` +
  `|(?:al|a) (?<noon>mediodia))`
const FRANJA = '(?:por|en) la (?<franja>manana|tarde|noche)'
const DATE =
  `(?:(?:(?:para|antes de) )?(?<day>pasado manana|manana|hoy)` +
  `|(?:para )?esta (?<today>manana|tarde|noche)` +
  `|(?:(?:para|antes de) el |antes del |el |este )(?:(?<next>proximo )?(?<weekday>${WEEKDAY})` +
  `|(?<monthDay>\\d{1,2} de (?:${MONTH})(?: de \\d{4})?)))`
// Tras estas palabras la fecha describe algo («el informe del lunes», «cada viernes») y se queda en el título.
const DESCRIBES = /(?:^| )(?:de|del|la|las|los|lo|un|una|en|sobre|con|por|a|y|o|que|desde|hasta|cada|pasado|ultimo)$/

// «la reunión del lunes a las 3»: la hora es de lo descrito, no de la tarea.
const DESCRIBED_DATE = new RegExp(
  `(?:^| )(?:de|del|la|los|cada|pasado) (?:${WEEKDAY}|manana|hoy|\\d{1,2} de (?:${MONTH}))$`,
)

const START = '(?<![^\\s,])'
const END_PATTERNS = [TIME, FRANJA, DATE].map((source) => new RegExp(`${START}${source}$`))
const BEGIN_PATTERNS = [TIME, FRANJA, DATE].map((source) => new RegExp(`^${source}(?=[\\s,])`))

const pad = (value: number) => String(value).padStart(2, '0')
const isoDay = (year: number, month: number, day: number) => `${year}-${pad(month)}-${pad(day)}`

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
}

/** Fecha y hora del reloj de Guatemala, sin depender de la zona de la máquina. */
function wallClock(now: Date): { date: string; time: string } {
  const iso = new Date(now.getTime() + OFFSET_MINUTES * 60_000).toISOString()
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) }
}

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

function readDate(groups: Record<string, string | undefined>, now: Date): Found | null {
  const today = wallClock(now).date
  if (groups.today !== undefined) return { date: today, franja: groups.today as Period }
  if (groups.day !== undefined) {
    const offset = groups.day === 'hoy' ? 0 : groups.day === 'manana' ? 1 : 2
    return { date: addDays(today, offset) }
  }
  if (groups.weekday !== undefined) {
    const date = calendarDay(groups.weekday, now)
    if (date === null) return null
    return { date: groups.next !== undefined && date === today ? addDays(date, 7) : date, weekly: true }
  }
  const date = calendarDay(groups.monthDay ?? '', now)
  return date === null ? null : { date }
}

/** Sin indicación, de 1 a 6 es de la tarde y de 7 a 12 se deja como se dice. */
function readTime(groups: Record<string, string | undefined>): Found | null {
  if (groups.noon !== undefined) return { time: { hour: 12, minute: 0 } }
  let hour = toNumber(groups.hour ?? '')
  const minute = groups.part === 'media' ? 30 : groups.part === 'cuarto' ? 15 : Number(groups.minute ?? 0)
  if (hour > 23 || minute > 59) return null

  const period = (groups.half === undefined ? groups.period : `${groups.half}m`) as Period | undefined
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
  return { time: { hour, minute } }
}

function readMatch(kind: number, match: RegExpExecArray, now: Date): Found | null {
  const groups = match.groups ?? {}
  if (kind === 0) return readTime(groups)
  if (kind === 1) return { franja: groups.franja as Period }
  return readDate(groups, now)
}

/** «a las 8 … por la noche»: la franja dicha aparte también decide la hora. */
function applyFranja(found: Found): { hour: number; minute: number } | undefined {
  const { time, franja } = found
  if (!time || !franja || franja === 'manana' || time.hour >= 12) return time
  return { ...time, hour: time.hour + 12 }
}

function toDue(title: string, found: Found, now: Date): Due {
  const current = wallClock(now)
  const time = applyFranja(found)
  const dueTime = time ? `${pad(time.hour)}:${pad(time.minute)}` : null
  let dueOn = found.date ?? null
  if (dueTime !== null) {
    const passed = (date: string) => date === current.date && dueTime <= current.time
    if (dueOn === null) dueOn = passed(current.date) ? addDays(current.date, 1) : current.date
    // «el domingo a las 8», dicho un domingo a las 10, es el domingo que viene.
    else if (found.weekly && passed(dueOn)) dueOn = addDays(dueOn, 7)
  }
  return { title, dueOn, dueTime }
}

type Cut = { found: Found; start: number; end: number }

/**
 * Lee expresiones de fecha, hora y franja desde un extremo del texto, una de cada una como máximo.
 * `null`: hay algo que parece fecha u hora pero no se puede leer sin adivinar, y no se toca nada.
 */
function scan(norm: string, from: 'start' | 'end', now: Date): Cut | null {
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
      const value = readMatch(kind, match, now)
      if (value === null) return null

      if (from === 'end') {
        cursor = norm.slice(0, match.index).replace(/[\s,]+$/, '').length
        if (kind === 2 && DESCRIBES.test(norm.slice(0, cursor))) return null
      } else {
        cursor = norm.length - rest.slice(match[0].length).replace(/^[\s,]+/, '').length
      }
      Object.assign(found, value, { franja: found.franja ?? value.franja })
      used.add(kind)
      // Una franja sola («correr por la mañana») no es una fecha: no corta nada.
      if (kind !== 1) {
        if (from === 'end') end = cursor
        else start = cursor
      }
      matched = true
      break
    }
    if (matched) continue
    const described = from === 'end' && found.date === undefined && DESCRIBED_DATE.test(norm.slice(0, end))
    return described && found.time !== undefined ? null : { found, start, end }
  }
}

const hasDue = (cut: Cut) => cut.found.date !== undefined || cut.found.time !== undefined

/**
 * Separa la fecha y la hora del título. Se buscan al final; al principio solo si después viene un verbo
 * en infinitivo, «que» o una coma. En medio de la frase se quedan como texto.
 */
export function extractDue(title: string, norm: string, now: Date): Due {
  const last = scan(norm, 'end', now)
  if (last && hasDue(last)) return toDue(title.slice(0, last.end), last.found, now)

  const first = last && scan(norm, 'start', now)
  if (first && hasDue(first)) {
    const rest = norm.slice(first.start)
    const comma = norm.slice(0, first.start).trimEnd().endsWith(',')
    if (comma || /^(?:que |\p{L}+(?:ar|er|ir)(?:me|te|se|nos|le|les|lo|la|los|las)*(?![\p{L}]))/u.test(rest)) {
      return toDue(title.slice(first.start), first.found, now)
    }
  }
  return { title, dueOn: null, dueTime: null }
}
