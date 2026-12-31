import { describe, expect, it } from 'vitest'
import { mergeRecord } from '../record/merge.js'
import { createClock, MIN_STAMP } from '../record/stamp.js'
import { nextOccurrence, repeatLabel } from './repeat.js'
import { completeTask, createTask, editTask, reopenTask, taskSchema, type Task, type TaskFields } from './task.js'

// Domingo 2026-12-27, 10:00 en Guatemala.
const DONE = '2026-12-27T16:00:00.000Z'
const clockAt = (ms: number, device = 'mac') => createClock(device, () => ms)
const clock = clockAt(Date.parse('2026-12-01T00:00:00.000Z'))

const task = (fields: Partial<TaskFields> = {}, id = 'k-1') =>
  createTask({ title: 'Basura', ...fields }, { id, createdAt: '2026-12-01T00:00:00.000Z', clock })
const done = (fields: Partial<TaskFields>, at = DONE) => completeTask(task(fields), clock, at)
/** La siguiente, que aquí tiene que existir. */
function following(completed: Task): Task {
  const made = nextOccurrence(completed)
  if (!made) throw new Error('no hubo siguiente')
  return made
}
const next = (fields: Partial<TaskFields>, at = DONE) => nextOccurrence(done(fields, at))?.fields

const dia = { every: 'dia' } as const
const semana = { every: 'semana' } as const
const mes = (day: number) => ({ every: 'mes', day }) as const

describe('la siguiente', () => {
  it('solo existe si está hecha y se repite', () => {
    expect(nextOccurrence(task({ repeat: dia }))).toBeNull()
    expect(nextOccurrence(done({}))).toBeNull()
    expect(nextOccurrence(done({ repeat: null }))).toBeNull()
    expect(nextOccurrence(editTask(task({ repeat: dia }), { status: 'archivada' }, clock))).toBeNull()
  })

  it('copia lo que describe la tarea, no lo que le pasó', () => {
    const fields: Partial<TaskFields> = {
      title: 'Sacar', notes: 'n', project: 'Casa', priority: 1, dueOn: '2026-12-27', dueTime: '19:00',
      estimateMinutes: 5, assignee: 'mac', source: 'voz', remindBefore: 15, repeat: semana,
      openboardId: 'CASA-1', snoozedUntil: DONE, topOn: '2026-12-27',
    }
    const completed = done(fields)
    const following = nextOccurrence({ ...completed, fields: { ...completed.fields, otro: 1 } as TaskFields })
    expect(following).toMatchObject({ kind: 'task', id: 'rep:1:k-1', createdAt: DONE })
    expect(following?.fields).toEqual({
      title: 'Sacar', notes: 'n', project: 'Casa', priority: 1, dueOn: '2027-01-03', dueTime: '19:00',
      estimateMinutes: 5, assignee: 'mac', source: 'voz', remindBefore: 15, repeat: semana,
      status: 'pendiente', doneAt: null, topOn: null,
    })
    expect(following?.stamps.title).toBe(completed.stamps.title)
    expect(following?.stamps.dueOn).toBe(completed.stamps.status)
    expect(following?.stamps.repeat).toBe(completed.stamps.status)
    for (const key of ['status', 'doneAt', 'topOn'] as const) expect(following?.stamps[key]).toBe(MIN_STAMP)
    expect(taskSchema.parse(following)).toEqual(following)
  })

  it('encadena el id sin mirar fechas', () => {
    const first = following(done({ repeat: dia }))
    const second = following(completeTask(first, clock, DONE))
    expect([first.id, second.id]).toEqual(['rep:1:k-1', 'rep:2:k-1'])
  })

  it('un id que no cabe no crea nada', () => {
    const long = completeTask(task({ repeat: dia }, 'x'.repeat(195)), clock, DONE)
    expect(nextOccurrence(long)).toBeNull()
  })

  it.each([
    ['diaria atrasada varios días: hoy', { repeat: dia, dueOn: '2026-12-20' }, '2026-12-27'],
    ['con hora ya pasada: mañana', { repeat: dia, dueOn: '2026-12-20', dueTime: '08:00' }, '2026-12-28'],
    ['con hora por venir: hoy', { repeat: dia, dueOn: '2026-12-20', dueTime: '11:00' }, '2026-12-27'],
    ['antes de tiempo: salta a la siguiente', { repeat: dia, dueOn: '2026-12-28' }, '2026-12-29'],
    ['semana antes de tiempo', { repeat: semana, dueOn: '2026-12-28' }, '2027-01-04'],
    ['semana muy antigua, mismo día', { repeat: semana, dueOn: '1900-01-01' }, '2026-12-28'],
    ['semana sin fecha: desde que se hizo', { repeat: semana, dueOn: null }, '2027-01-03'],
    ['diaria sin fecha: después de hoy', { repeat: dia, dueOn: null }, '2026-12-28'],
    ['cambio de año', { repeat: dia, dueOn: '2026-12-31' }, '2027-01-01'],
    ['mensual que cambia de año', { repeat: mes(5), dueOn: '2026-12-05' }, '2027-01-05'],
  ] satisfies [string, Partial<TaskFields>, string][])('%s', (_name, fields, dueOn) => {
    expect(next(fields)?.dueOn).toBe(dueOn)
  })

  it('a las 23:30 de Guatemala sigue siendo ese día, aunque en UTC ya sea otro', () => {
    expect(next({ repeat: dia, dueOn: '2026-12-20' }, '2026-12-28T05:30:00.000Z')?.dueOn).toBe('2026-12-27')
  })

  it.each([
    ['2027-01-31', ['2027-02-28', '2027-03-31', '2027-04-30']],
    ['2028-01-31', ['2028-02-29', '2028-03-31']],
  ])('desde %s recuerda el 31', (start, expected) => {
    let current = task({ repeat: mes(31), dueOn: start })
    const seen = expected.map(() => {
      current = following(completeTask(current, clock, `${current.fields.dueOn}T16:00:00.000Z`))
      expect(current.fields.repeat).toEqual(mes(31))
      return current.fields.dueOn
    })
    expect(seen).toEqual(expected)
  })

  it('si alguien movió la fecha, manda el día nuevo', () => {
    expect(next({ repeat: mes(31), dueOn: '2027-02-10' })).toMatchObject({ dueOn: '2027-03-10', repeat: mes(10) })
    expect(next({ repeat: mes(5), dueOn: '2027-02-28' })).toMatchObject({ dueOn: '2027-03-28', repeat: mes(28) })
  })
})

describe('en dos equipos', () => {
  const start = task({ repeat: dia, dueOn: '2026-12-27' })
  const complete = (device: string, at: string) => completeTask(start, clockAt(Date.parse(at), device), at)

  it('completar la misma deja una sola siguiente', () => {
    const mac = following(complete('mac', DONE))
    const pc = following(complete('pc', '2026-12-27T18:00:00.000Z'))
    expect(mac.id).toBe(pc.id)
    const merged = mergeRecord(mac, pc)
    expect(merged).toEqual(mergeRecord(pc, mac))
    expect(merged.fields).toMatchObject({ status: 'pendiente', dueOn: '2026-12-28' })
  })

  it('completar tarde la anterior no reabre la siguiente ya hecha', () => {
    const mac = following(complete('mac', DONE))
    const later = '2026-12-28T16:00:00.000Z'
    const macDone = completeTask(mac, clockAt(Date.parse(later)), later)
    const pc = following(complete('pc', '2026-12-29T16:00:00.000Z'))
    expect(mergeRecord(macDone, pc).fields).toMatchObject({ status: 'hecha', doneAt: later })
  })

  it('reabrir y volver a completar da el mismo id', () => {
    const again = completeTask(reopenTask(complete('mac', DONE), clock), clock, DONE)
    expect(nextOccurrence(again)?.id).toBe('rep:1:k-1')
  })
})

describe('etiqueta', () => {
  it('dice cada cuánto', () => {
    expect([dia, semana, mes(5)].map(repeatLabel)).toEqual(['cada día', 'cada semana', 'cada mes'])
  })
})
