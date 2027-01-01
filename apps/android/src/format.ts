import { addDays, durationText, repeatLabel, wallClock, type Repeat } from '@kairo/core'

// Escritos a mano: así no dependen de lo que traiga `Intl` en cada teléfono.
const DAYS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
const MONTHS = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
]

export function greeting(now: Date): string {
  const hour = Number(wallClock(now).time.slice(0, 2))
  const part = hour >= 5 && hour < 12 ? 'Buenos días' : hour >= 12 && hour < 19 ? 'Buenas tardes' : 'Buenas noches'
  return `${part}, señor`
}

function longDate(day: string): string {
  const date = new Date(`${day}T00:00:00Z`)
  return `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} de ${MONTHS[date.getUTCMonth()]}`
}

export const todayLabel = (now: Date): string => longDate(wallClock(now).date)

function timeLabel(time: string): string {
  const [hour = 0, minute = '00'] = [Number(time.slice(0, 2)), time.slice(3)]
  return `${hour % 12 || 12}:${minute} ${hour < 12 ? 'a. m.' : 'p. m.'}`
}

export function dueLabel(
  dueOn: string | null,
  dueTime: string | null,
  now: Date,
  remindBefore?: number | null,
  repeat?: Repeat | null,
): string {
  const again = repeat ? ` · ${repeatLabel(repeat)}` : ''
  if (dueOn === null) return `Sin fecha${again}`
  const today = wallClock(now).date
  // El año solo cuando la fecha cae lejos y se podría confundir.
  const far = Math.abs(Date.parse(dueOn) - Date.parse(today)) > 300 * 86_400_000
  const day =
    dueOn === today
      ? 'Hoy'
      : dueOn === addDays(today, 1)
        ? 'Mañana'
        : `${longDate(dueOn)}${far ? ` de ${dueOn.slice(0, 4)}` : ''}`
  if (dueTime === null) return `${day}${again}`
  const early = remindBefore ? ` · avisa ${remindBefore} min antes` : ''
  return `${day}, ${timeLabel(dueTime)}${early}${again}`
}

/** Junta lo que se sabe de una tarea: cuándo y cuánto dura. */
export const detailLabel = (due: string | null, estimateMinutes?: number | null): string =>
  [due, estimateMinutes ? `~${durationText(estimateMinutes)}` : null].filter(Boolean).join(' · ')
