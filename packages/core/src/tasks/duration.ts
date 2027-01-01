import { onlyDates, PAST } from './dates.js'
import { fold, NUMBER_WORDS, toNumber, UNSURE, WORDS } from './text.js'

const MAX_MINUTES = 1440

const HOURS = `(?<hours>\\d{1,4} ?|(?:${WORDS}) )(?:horas?|hrs?|h)`
// «2 horas y media», «1 h 30», «1 hora 30 minutos».
const EXTRA = `(?: y (?<part>media|cuarto)(?! de hora| hora)|(?: y)? ?(?<extra>\\d{1,2}|${WORDS})(?: ?(?:minutos?|mins?))?)?`
const SPAN =
  `(?:${HOURS}${EXTRA}|(?:una? )?hora y (?<lone>media|cuarto)|(?<half>media hora)|(?<quarter>un cuarto de hora)` +
  `|(?<minutes>\\d{1,4} ?|(?:${WORDS}) )(?:minutos?|mins?))`

const ANYWHERE = new RegExp(`(?<![^\\s,])${SPAN}(?![\\p{L}\\p{N}])`, 'gu')
const WHOLE = new RegExp(`^${SPAN}$`, 'u')

function minutesOf(groups: Record<string, string | undefined>): number | null {
  const { hours, part, extra, lone, half, quarter, minutes } = groups
  const fraction = (word: string | undefined) => (word === 'media' ? 30 : word === 'cuarto' ? 15 : 0)
  let total: number
  if (hours !== undefined) {
    const rest = extra === undefined ? fraction(part) : toNumber(extra)
    if (rest > 59) return null
    total = toNumber(hours.trim()) * 60 + rest
  } else if (lone !== undefined) total = 60 + fraction(lone)
  else if (half !== undefined) total = 30
  else if (quarter !== undefined) total = 15
  else total = toNumber((minutes ?? '').trim())
  return total >= 1 && total <= MAX_MINUTES ? total : null
}

/** Con esto delante, la cantidad dice cuándo, cada cuánto o cuál: no cuánto dura. */
const NOT_A_LENGTH =
  /(?:^| )(?:en|dentro|cada|hace|hasta|desde|antes|despues|tras|faltan?|quedan?|cerca|alrededor|eso|a|al|el|la|los|las|mas|menos|dame|regalame|necesito|primer[oa]s|ultim[oa]s|proxim[oa]s|siguientes)$/
const CONNECTOR = /(?:^| )(?<word>de|por|durante)$/

/** `cut`: el tramo que sobra en el título; `null` si el título se deja entero («reunión de 2 horas»). */
export type Length = { minutes: number; cut: { from: number; to: number } | null }

/**
 * La duración de un encargo, sobre el texto plegado. Solo vale al final o seguida de fecha u hora; ante la
 * duda, `null`: una duración inventada es peor que ninguna.
 */
export function findDuration(text: string, norm: string): Length | null {
  if (PAST.test(text.toLowerCase())) return null
  for (const match of norm.matchAll(ANYWHERE)) {
    const to = match.index + match[0].length
    if (!onlyDates(norm.slice(to))) continue
    const raw = norm.slice(0, match.index).trimEnd()
    // «1,5 horas»: la coma pegada a la cifra es un decimal.
    if (/\d[,.]$/.test(norm.slice(0, match.index))) continue
    let head = raw.replace(/[\s,;:.]+$/, '')
    const connector = CONNECTOR.exec(head)
    const word = connector?.groups?.word
    if (connector) head = head.slice(0, connector.index)
    if (NOT_A_LENGTH.test(head) || UNSURE.test(head)) continue
    const minutes = minutesOf(match.groups ?? {})
    if (minutes === null) continue
    return { minutes, cut: word === 'de' ? null : { from: head.length, to } }
  }
  return null
}

/** La respuesta a «¿cuánto le tomará?»: una duración sola, o un número de minutos. */
export function readDuration(text: string): number | null {
  const norm = fold(text.normalize('NFC').replace(/\s+/g, ' ').trim())
    .replace(/[\s.,;:!]+$/, '')
    .replace(/^(?:por|de|durante) /, '')
  if (/^\d{1,4}$/.test(norm) || Object.hasOwn(NUMBER_WORDS, norm)) {
    const minutes = toNumber(norm)
    return minutes >= 1 && minutes <= MAX_MINUTES ? minutes : null
  }
  const groups = WHOLE.exec(norm)?.groups
  return groups ? minutesOf(groups) : null
}

/** «15 min», «2 h», «1 h 30 min». */
export function durationText(minutes: number): string {
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (hours === 0) return `${rest} min`
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`
}
