import { describe, expect, it } from 'vitest'
import { createClock } from '../record/stamp.js'
import { createTask, type TaskFields } from '../tasks/task.js'
import { dueReminders, reminderWindow } from './reminders.js'

const at = (time: string, day = '2026-12-28') => new Date(`${day}T${time}:00.000-06:00`)
const clock = createClock('pc', () => 1000)
const task = (id: string, fields: Partial<TaskFields> = {}) =>
  createTask(
    { title: id, dueOn: '2026-12-28', dueTime: '08:00', ...fields },
    { id, createdAt: at('05:00').toISOString(), clock },
  )
const ids = (tasks: ReturnType<typeof task>[], from: string, to: string) =>
  dueReminders(tasks, at(from), at(to), 'pc').map((each) => each.taskId)

describe('dueReminders', () => {
  it('usa el intervalo (desde, hasta] en hora de Guatemala', () => {
    expect(dueReminders([task('a')], at('07:59'), at('08:00'), 'pc')).toEqual([{ taskId: 'a', at: at('08:00').toISOString() }])
    expect(ids([task('a')], '08:00', '08:01')).toEqual([])
    expect(ids([task('a')], '07:00', '07:59')).toEqual([])
  })

  it('solo abiertas, con fecha y hora, de este equipo o de cualquiera', () => {
    const tasks = [
      task('mía', { assignee: 'pc' }),
      task('de todos'),
      task('ajena', { assignee: 'telefono' }),
      task('sin hora', { dueTime: null }),
      task('hecha', { status: 'hecha' }),
      task('archivada', { status: 'archivada' }),
      task('en curso', { status: 'en_curso', dueTime: '07:30' }),
    ]
    expect(ids(tasks, '07:00', '09:00')).toEqual(['en curso', 'mía', 'de todos'])
  })

  it('la Mac y el teléfono avisan de todas, sin importar a quién estén asignadas', () => {
    const tasks = [task('a', { assignee: 'pc' }), task('b', { assignee: 'mac' }), task('c', { assignee: 'telefono' }), task('d')]
    for (const device of ['mac', 'telefono'] as const) {
      expect(dueReminders(tasks, at('07:00'), at('09:00'), device).map((each) => each.taskId)).toEqual(['a', 'b', 'c', 'd'])
    }
  })
})

describe('reminderWindow', () => {
  it('la primera vez parte de ahora', () => {
    expect(reminderWindow(null, at('08:00'))).toEqual({ from: at('08:00'), to: at('08:00') })
  })

  it('parte de lo último revisado', () => {
    expect(reminderWindow(at('07:00').toISOString(), at('08:00'))).toEqual({ from: at('07:00'), to: at('08:00') })
  })

  it('nunca antes de la medianoche de hoy, e incluye las 00:00', () => {
    const window = reminderWindow(at('07:00', '2026-12-25').toISOString(), at('08:00'))
    if (!window) throw new Error('sin ventana')
    const early = task('temprano', { dueTime: '00:00' })
    const before = task('ayer', { dueOn: '2026-12-27', dueTime: '23:59' })
    expect(dueReminders([early, before], window.from, window.to, 'pc').map((each) => each.taskId)).toEqual(['temprano'])
  })

  it('si el reloj retrocede un poco no repite; si lo guardado es absurdo, empieza de nuevo', () => {
    expect(reminderWindow(at('08:00').toISOString(), at('07:59'))).toBeNull()
    expect(reminderWindow(at('08:00', '2027-01-30').toISOString(), at('08:00'))).toEqual({ from: at('08:00'), to: at('08:00') })
    expect(reminderWindow('basura', at('08:00'))).toEqual({ from: at('08:00'), to: at('08:00') })
  })
})

describe('dueReminders · aviso anticipado y posponer', () => {
  const stamps = (tasks: ReturnType<typeof task>[], from: Date, to: Date) =>
    dueReminders(tasks, from, to, 'pc').map((each) => each.at)
  const iso = (time: string, day?: string) => at(time, day).toISOString()
  const early = task('a', { remindBefore: 15 })

  it('salen el anticipado y el de la hora', () => {
    expect(stamps([early], at('07:00'), at('07:45'))).toEqual([iso('07:45')])
    expect(stamps([early], at('07:45'), at('08:00'))).toEqual([iso('08:00')])
  })

  it('si caen juntos en la ventana, sale solo el último', () => {
    expect(stamps([early], at('07:00'), at('09:00'))).toEqual([iso('08:00')])
  })

  it('el anticipado puede caer el día anterior', () => {
    const midnight = task('a', { dueTime: '00:05', remindBefore: 15 })
    expect(stamps([midnight], at('23:00', '2026-12-27'), at('23:55', '2026-12-27'))).toEqual([iso('23:50', '2026-12-27')])
  })

  it('posponer calla lo anterior y avisa en la nueva hora', () => {
    const snoozed = task('a', { remindBefore: 15, snoozedUntil: iso('07:55') })
    expect(stamps([snoozed], at('07:00'), at('07:54'))).toEqual([])
    expect(stamps([snoozed], at('07:54'), at('07:55'))).toEqual([iso('07:55')])
    expect(stamps([snoozed], at('07:55'), at('08:00'))).toEqual([iso('08:00')])
    const tomorrow = task('a', { snoozedUntil: iso('08:00', '2026-12-29') })
    expect(stamps([tomorrow], at('07:00'), at('23:00'))).toEqual([])
  })

  it('una tarea sin fecha ni hora también vuelve si se pospuso', () => {
    const loose = task('a', { dueOn: null, dueTime: null, snoozedUntil: iso('09:00'), remindBefore: 15 })
    expect(stamps([loose], at('07:00'), at('10:00'))).toEqual([iso('09:00')])
  })

  it('completada no avisa y el orden se mantiene entre tareas', () => {
    const done = task('hecha', { status: 'hecha', snoozedUntil: iso('07:30') })
    const later = task('b', { dueTime: '07:50' })
    expect(ids([done, early, later], '07:00', '07:55')).toEqual(['a', 'b'])
  })
})
