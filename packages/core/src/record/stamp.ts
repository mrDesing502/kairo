import { z } from 'zod'

/**
 * `<ms, 15 dígitos>-<contador, 6 dígitos>-<equipo>`.
 * Los anchos fijos y el equipo en ASCII permiten comparar sellos como texto, igual que Postgres con `collate "C"`.
 */
export type Stamp = string

export type Clock = { tick(): Stamp; observe(remote: Stamp): void; last(): Stamp }

const DEVICE = '[A-Za-z0-9_-]{1,64}'
const MS_DIGITS = 15
const COUNTER_DIGITS = 6
const MAX_MS = 10 ** MS_DIGITS - 1
const MAX_COUNTER = 10 ** COUNTER_DIGITS - 1

export const stampSchema = z
  .string()
  .regex(new RegExp(`^\\d{${MS_DIGITS}}-\\d{${COUNTER_DIGITS}}-${DEVICE}$`), 'Sello inválido')

/** El sello más antiguo posible, para valores que no deben pisar a ningún otro. */
export const MIN_STAMP: Stamp = `${'0'.repeat(MS_DIGITS)}-${'0'.repeat(COUNTER_DIGITS)}-0`

const deviceIdSchema = z.string().regex(new RegExp(`^${DEVICE}$`), 'Identificador de equipo inválido')

/** Orden por código de carácter; nunca `localeCompare`. */
export function compareStamps(a: Stamp, b: Stamp): -1 | 0 | 1 {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function parseStamp(stamp: Stamp): { ms: number; counter: number } {
  const valid = stampSchema.parse(stamp)
  return {
    ms: Number(valid.slice(0, MS_DIGITS)),
    counter: Number(valid.slice(MS_DIGITS + 1, MS_DIGITS + 1 + COUNTER_DIGITS)),
  }
}

/** Reloj lógico híbrido: sigue la hora del equipo, pero nunca retrocede. */
export function createClock(deviceId: string, now: () => number, last?: Stamp): Clock {
  const device = deviceIdSchema.parse(deviceId)
  let { ms, counter } = last === undefined ? { ms: 0, counter: 0 } : parseStamp(last)

  const current = (): Stamp =>
    `${String(ms).padStart(MS_DIGITS, '0')}-${String(counter).padStart(COUNTER_DIGITS, '0')}-${device}`

  return {
    tick() {
      const wall = Math.floor(now())
      if (!(wall >= 0 && wall <= MAX_MS)) throw new RangeError(`Hora fuera de rango: ${wall}`)

      if (wall > ms) {
        ms = wall
        counter = 0
      } else if (counter < MAX_COUNTER) {
        counter += 1
      } else {
        // Contador agotado: se toma prestado el milisegundo siguiente.
        if (ms >= MAX_MS) throw new RangeError('No quedan sellos disponibles')
        ms += 1
        counter = 0
      }
      return current()
    },
    observe(remote) {
      const seen = parseStamp(remote)
      if (seen.ms > ms || (seen.ms === ms && seen.counter > counter)) {
        ms = seen.ms
        counter = seen.counter
      }
    },
    last: current,
  }
}
