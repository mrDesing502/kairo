import { wallClock } from '@kairo/core'
import { z } from 'zod'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

export const isLocalUrl = (url: string): boolean => URL.canParse(url) && LOCAL_HOSTS.has(new URL(url).hostname)

const startSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/)

/** `YYYY-MM-DDTHH:mm` de Guatemala. */
export function parseSimulatedStart(value: string): Date {
  const start = new Date(startSchema.safeParse(value).success ? `${value}:00.000-06:00` : NaN)
  // Un 30 de febrero pasaría a marzo en vez de fallar.
  if (Number.isNaN(start.getTime()) || wallClock(start).date !== value.slice(0, 10)) {
    throw new Error('--ahora debe ser una fecha y hora como YYYY-MM-DDTHH:mm.')
  }
  return start
}

/** Hora simulada: empieza en `start` y avanza con el reloj real, más lo que se adelante a mano. */
export function createSimulatedClock(start: Date, real: () => number = Date.now) {
  const began = real()
  let skipped = 0
  return {
    now: () => new Date(start.getTime() + skipped + real() - began),
    advance(ms: number) {
      skipped += ms
    },
  }
}
