import { startOfDay, wallClock } from '../tasks/dates.js'
import { isOpen } from '../tasks/next.js'
import type { Device, Task } from '../tasks/task.js'

/** Más adelantado que esto, lo guardado viene de un reloj mal puesto. */
const CLOCK_SLACK_MS = 3_600_000

/** El instante (ms) de la fecha y hora de la tarea, o `null` si le falta alguna. */
export function dueInstant({ dueOn, dueTime }: Pick<Task['fields'], 'dueOn' | 'dueTime'>): number | null {
  if (dueOn === null || dueTime === null) return null
  return startOfDay(dueOn) + (Number(dueTime.slice(0, 2)) * 60 + Number(dueTime.slice(3))) * 60_000
}

/** Todos los instantes en que la tarea debe avisar. */
function alarms(fields: Task['fields']): number[] {
  const due = dueInstant(fields)
  const early = due !== null && fields.remindBefore ? [due - fields.remindBefore * 60_000] : []
  const times = due === null ? early : [...early, due]
  if (!fields.snoozedUntil) return times
  // Posponer calla lo que iba antes.
  const until = Date.parse(fields.snoozedUntil)
  return [...times.filter((time) => time > until), until]
}

/**
 * Las tareas con un aviso en `(from, to]`; de cada una, solo el último. La Mac y el teléfono avisan de
 * todas; la PC, solo de las suyas y las de cualquiera.
 */
export function dueReminders(tasks: Task[], from: Date, to: Date, device: Device): { taskId: string; at: string }[] {
  const mine = ({ fields: { assignee } }: Task) => device !== 'pc' || assignee === device || assignee === 'cualquiera'
  return tasks
    .filter((task) => isOpen(task) && mine(task))
    .flatMap(({ id, fields }) => {
      const inWindow = alarms(fields).filter((at) => at > from.getTime() && at <= to.getTime())
      return inWindow.length > 0 ? [{ taskId: id, at: new Date(Math.max(...inWindow)).toISOString() }] : []
    })
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
}

/**
 * Lo que toca revisar: desde lo último revisado, sin ir más atrás de la medianoche de hoy.
 * `null` si el reloj retrocedió y no hay nada nuevo que anotar.
 */
export function reminderWindow(checked: string | null, now: Date): { from: Date; to: Date } | null {
  const last = checked === null ? NaN : Date.parse(checked)
  if (Number.isNaN(last) || last > now.getTime() + CLOCK_SLACK_MS) return { from: now, to: now }
  if (last > now.getTime()) return null
  // Un milisegundo antes, para que lo de las 00:00 entre en `(from, to]`.
  return { from: new Date(Math.max(last, startOfDay(wallClock(now).date) - 1)), to: now }
}
