import { describe, expect, it } from 'vitest'
import { mergeRecord } from '../record/merge.js'
import { createClock } from '../record/stamp.js'
import { completeTask, createTask, editTask, reopenTask, taskFieldsSchema, taskSchema, type TaskFields } from './task.js'

const CREATED = '2026-12-27T16:00:00.000Z'
const DONE = '2026-12-27T18:00:00.000Z'
const clockAt = (ms = 1000, device = 'pc') => createClock(device, () => ms)
const make = (input: Partial<TaskFields> & { title: string } = { title: 'Llamar' }, clock = clockAt()) =>
  createTask(input, { id: 't1', createdAt: CREATED, clock })

describe('createTask', () => {
  it('aplica los valores por defecto', () => {
    expect(make().fields).toEqual({
      title: 'Llamar',
      notes: '',
      project: null,
      priority: 2,
      dueOn: null,
      dueTime: null,
      estimateMinutes: null,
      assignee: 'cualquiera',
      status: 'pendiente',
      doneAt: null,
      topOn: null,
      source: 'texto',
    })
    expect(make().kind).toBe('task')
  })

  it('recorta el título y un undefined no pisa el valor por defecto', () => {
    const task = make({ title: '  Llamar  ', priority: undefined })
    expect(task.fields.title).toBe('Llamar')
    expect(task.fields.priority).toBe(2)
  })

  it.each([
    ['vacío', ''],
    ['solo espacios', '   '],
    ['de 201 caracteres', 'a'.repeat(201)],
  ])('rechaza un título %s', (_name, title) => {
    expect(() => make({ title })).toThrow()
  })

  it('admite 200 caracteres', () => {
    expect(make({ title: 'a'.repeat(200) }).fields.title).toHaveLength(200)
  })

  it.each<[string, Partial<TaskFields>]>([
    ['30 de febrero', { dueOn: '2026-02-30' }],
    ['29 de febrero en año no bisiesto', { dueOn: '2027-02-29' }],
    ['fecha con otro formato', { dueOn: '27/12/2026' }],
    ['las 25:00', { dueOn: '2026-12-27', dueTime: '25:00' }],
    ['minuto 60', { dueOn: '2026-12-27', dueTime: '10:60' }],
    ['hora sin fecha', { dueTime: '10:00' }],
    ['topOn imposible', { topOn: '2026-13-01' }],
  ])('rechaza: %s', (_name, change) => {
    expect(() => make({ title: 'x', ...change })).toThrow()
  })

  it('rechaza un createdAt inválido', () => {
    expect(() => createTask({ title: 'x' }, { id: 't1', createdAt: 'ayer', clock: clockAt() })).toThrow()
  })
})

describe('editTask', () => {
  it('cambia y recorta el título', () => {
    expect(editTask(make(), { title: ' Otro ' }, clockAt(2000)).fields.title).toBe('Otro')
  })

  it('valida el resultado', () => {
    expect(() => editTask(make(), { title: ' ' }, clockAt(2000))).toThrow()
    expect(() => editTask(make(), { dueTime: '10:00' }, clockAt(2000))).toThrow()
    const timed = make({ title: 'x', dueOn: '2026-12-28', dueTime: '10:00' })
    expect(() => editTask(timed, { dueOn: null }, clockAt(2000))).toThrow()
    expect(editTask(timed, { dueOn: null, dueTime: null }, clockAt(2000)).fields.dueOn).toBeNull()
  })

  it('una hora huérfana que deja la fusión no impide editar otros campos', () => {
    const base = make({ title: 'x', dueOn: '2026-12-28' })
    const withTime = editTask(base, { dueTime: '10:00' }, clockAt(2000, 'mac'))
    const withoutDate = editTask(base, { dueOn: null }, clockAt(3000, 'telefono'))
    const merged = mergeRecord(withTime, withoutDate)
    expect(taskSchema.safeParse(merged).success).toBe(true)
    expect(completeTask(merged, clockAt(4000), DONE).fields.status).toBe('hecha')
  })
})

describe('completeTask y reopenTask', () => {
  it('fijan status y doneAt juntos, con el mismo sello', () => {
    const done = completeTask(make(), clockAt(2000), DONE)
    expect(done.fields).toMatchObject({ status: 'hecha', doneAt: DONE })
    expect(done.stamps.status).toBe(done.stamps.doneAt)
    const open = reopenTask(done, clockAt(3000))
    expect(open.fields).toMatchObject({ status: 'pendiente', doneAt: null })
    expect(open.stamps.status).toBe(open.stamps.doneAt)
  })

  it('completar dos veces conserva la primera hora; reabrir una pendiente no cambia nada', () => {
    const done = completeTask(make(), clockAt(2000), DONE)
    expect(completeTask(done, clockAt(3000), '2026-12-28T10:00:00.000Z')).toBe(done)
    const open = make()
    expect(reopenTask(open, clockAt(3000))).toBe(open)
  })

  it('reabrir una archivada sella también doneAt: no queda pendiente con hora de término', () => {
    const base = make()
    const done = completeTask(base, clockAt(2000, 'mac'), DONE)
    const archived = editTask(base, { status: 'archivada' }, clockAt(1500))
    const merged = mergeRecord(done, reopenTask(archived, clockAt(3000, 'telefono')))
    expect(merged.fields).toMatchObject({ status: 'pendiente', doneAt: null })
  })

  it('el sello supera al de un equipo adelantado', () => {
    const remote = make({ title: 'x' }, clockAt(9_000_000, 'telefono'))
    const done = completeTask(remote, clockAt(1000), DONE)
    expect(done.stamps.status > remote.stamps.status).toBe(true)
  })

  it('rechaza una hora de término inválida', () => {
    expect(() => completeTask(make(), clockAt(2000), 'ahora')).toThrow()
  })
})

describe('taskSchema y taskFieldsSchema', () => {
  it('conserva campos desconocidos de otra versión', () => {
    const task = make()
    const future = {
      ...task,
      fields: { ...task.fields, color: 'rojo' },
      stamps: { ...task.stamps, color: task.stamps.title },
    }
    expect(taskSchema.parse(future)).toEqual(future)
    expect(taskFieldsSchema.parse(future.fields)).toEqual(future.fields)
    expect(editTask(taskSchema.parse(future), { notes: 'n' }, clockAt(2000)).fields).toMatchObject({ color: 'rojo' })
  })

  it('rechaza otro kind, campos faltantes y hora sin fecha en los campos', () => {
    const task = make()
    expect(taskSchema.safeParse({ ...task, kind: 'event' }).success).toBe(false)
    expect(taskSchema.safeParse({ ...task, fields: {}, stamps: {} }).success).toBe(false)
    expect(taskFieldsSchema.safeParse({ ...task.fields, dueTime: '10:00' }).success).toBe(false)
  })
})

describe('revisión: status y doneAt en editTask', () => {
  const done = completeTask(make(), clockAt(2000), DONE)

  it.each<[string, ReturnType<typeof make>, Partial<TaskFields>]>([
    ['pasar a hecha', make(), { status: 'hecha' }],
    ['pasar a hecha con su hora', make(), { status: 'hecha', doneAt: DONE }],
    ['poner doneAt suelto', make(), { doneAt: DONE }],
    ['borrar doneAt de una hecha', done, { doneAt: null }],
    ['sacar de hecha', done, { status: 'pendiente' }],
    ['archivar una hecha', done, { status: 'archivada' }],
  ])('rechaza %s', (_name, task, patch) => {
    expect(() => editTask(task, patch, clockAt(3000))).toThrow()
  })

  it('permite en_curso, archivada y repetir los valores actuales', () => {
    expect(editTask(make(), { status: 'en_curso' }, clockAt(3000)).fields.status).toBe('en_curso')
    expect(editTask(make(), { status: 'archivada', doneAt: null }, clockAt(3000)).fields.status).toBe('archivada')
    expect(editTask(done, { status: 'hecha', doneAt: DONE, notes: 'n' }, clockAt(3000)).fields.notes).toBe('n')
  })
})

describe('aviso anticipado y posponer', () => {
  it('son opcionales y admiten vaciarse', () => {
    const task = make({ title: 'Llamar', remindBefore: 15 })
    expect(task.fields.remindBefore).toBe(15)
    const snoozed = editTask(task, { snoozedUntil: DONE, remindBefore: null }, clockAt(2000))
    expect(taskSchema.parse(snoozed).fields).toMatchObject({ snoozedUntil: DONE, remindBefore: null })
  })

  it.each<[string, Partial<TaskFields>]>([
    ['aviso de 0', { remindBefore: 0 }],
    ['aviso de más de un día', { remindBefore: 1441 }],
    ['aviso con decimales', { remindBefore: 1.5 }],
    ['pospuesto sin milisegundos', { snoozedUntil: '2026-12-27T18:00:00Z' }],
  ])('rechaza %s', (_name, fields) => {
    expect(() => make({ title: 'Llamar', ...fields })).toThrow()
  })
})
