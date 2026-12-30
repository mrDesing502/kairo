import { startOfDay, wallClock } from '../tasks/dates.js'
import { isOpen } from '../tasks/next.js'
import type { Device, Task } from '../tasks/task.js'

/** Más adelantado que esto, lo guardado viene de un reloj mal puesto. */
const CLOCK_SLACK_MS = 3_600_000

/**
 * Las tareas cuya hora cae en `(from, to]`. La Mac y el teléfono avisan de todas;
 * la PC, solo de las suyas y las de cualquiera.
 */
export function dueReminders(tasks: Task[], from: Date, to: Date, device: Device): { taskId: string; at: string }[] {
  const mine = ({ fields: { assignee } }: Task) => device !== 'pc' || assignee === device || assignee === 'cualquiera'
  return tasks
    .filter((task) => isOpen(task) && mine(task))
    .flatMap(({ id, fields: { dueOn, dueTime } }) => {
      if (dueOn === null || dueTime === null) return []
      const minutes = Number(dueTime.slice(0, 2)) * 60 + Number(dueTime.slice(3))
      const at = startOfDay(dueOn) + minutes * 60_000
      return at > from.getTime() && at <= to.getTime() ? [{ taskId: id, at: new Date(at).toISOString() }] : []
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
