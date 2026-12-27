import { describe, expect, it } from 'vitest'
import { mergeRecord } from './merge.js'
import { createRecord, editRecord, type Rec } from './record.js'
import { createClock } from './stamp.js'

type Fields = { title: string; status: 'pendiente' | 'hecha'; tags: string[] }

const CREATED = '2026-12-27T16:00:00.000Z'
const base: Fields = { title: 'Llamar', status: 'pendiente', tags: [] }

function clocks() {
  let now = 1000
  const time = () => (now += 10)
  return { pc: createClock('pc', time), telefono: createClock('telefono', time) }
}

describe('mergeRecord', () => {
  it('es conmutativa e idempotente', () => {
    const { pc, telefono } = clocks()
    const origin = createRecord('task', 't1', base, pc, CREATED)
    const a = editRecord(origin, { title: 'Llamar a Ana' }, pc)
    const b = editRecord(origin, { status: 'hecha' }, telefono)
    const ab = mergeRecord(a, b)
    expect(ab).toEqual(mergeRecord(b, a))
    expect(mergeRecord(ab, ab)).toEqual(ab)
    expect(mergeRecord(ab, a)).toEqual(ab)
    expect(mergeRecord(ab, b)).toEqual(ab)
  })

  it('es asociativa', () => {
    const { pc, telefono } = clocks()
    const origin = createRecord('task', 't1', base, pc, CREATED)
    const a = editRecord(origin, { title: 'A' }, pc)
    const b = editRecord(origin, { title: 'B' }, telefono)
    const c = editRecord(origin, { status: 'hecha' }, pc)
    expect(mergeRecord(mergeRecord(a, b), c)).toEqual(mergeRecord(a, mergeRecord(b, c)))
  })

  it('completar en un equipo y editar el título después conserva ambas cosas', () => {
    const { pc, telefono } = clocks()
    const origin = createRecord('task', 't1', base, pc, CREATED)
    const done = editRecord(origin, { status: 'hecha' }, telefono)
    const renamed = editRecord(origin, { title: 'Llamar a Ana' }, pc)
    expect(mergeRecord(done, renamed).fields).toEqual({ title: 'Llamar a Ana', status: 'hecha', tags: [] })
  })

  it('dos registros con el mismo id calculado se vuelven uno, con el createdAt menor', () => {
    const { pc, telefono } = clocks()
    const early = createRecord('focus_day', 'focus:2026-12-27', { dayOff: false }, pc, '2026-12-27T12:00:00.000Z')
    const late = createRecord('focus_day', 'focus:2026-12-27', { dayOff: true }, telefono, '2026-12-27T13:00:00.000Z')
    for (const merged of [mergeRecord(early, late), mergeRecord(late, early)]) {
      expect(merged.createdAt).toBe('2026-12-27T12:00:00.000Z')
      expect(merged.fields.dayOff).toBe(true)
      expect(merged.stamps.dayOff).toBe(late.stamps.dayOff)
    }
  })

  it('conserva los campos que solo tiene un lado', () => {
    const { pc } = clocks()
    const a = createRecord<Record<string, unknown>>('settings', 's', { uno: 1 }, pc, CREATED)
    const b = createRecord<Record<string, unknown>>('settings', 's', { constructor: 2 }, pc, CREATED)
    expect(mergeRecord(a, b).fields).toEqual({ uno: 1, constructor: 2 })
    expect(mergeRecord(b, a)).toEqual(mergeRecord(a, b))
  })

  it('con el mismo sello y valores distintos gana el mismo en ambos órdenes', () => {
    const stamp = '000000000001000-000000-pc'
    const make = (title: string): Rec<{ title: string }> => ({
      kind: 'task',
      id: 't1',
      createdAt: CREATED,
      fields: { title },
      stamps: { title: stamp },
    })
    // Desempate: mayor JSON canónico por código de carácter.
    expect(mergeRecord(make('alfa'), make('beta')).fields.title).toBe('beta')
    expect(mergeRecord(make('beta'), make('alfa')).fields.title).toBe('beta')
  })

  it('rechaza distinto kind o id', () => {
    const { pc } = clocks()
    const a = createRecord('task', 't1', base, pc, CREATED)
    expect(() => mergeRecord(a, { ...a, id: 't2' })).toThrow()
    expect(() => mergeRecord(a, { ...a, kind: 'event' })).toThrow()
  })

  it('no modifica las entradas', () => {
    const { pc, telefono } = clocks()
    const origin = createRecord('task', 't1', base, pc, CREATED)
    const other = editRecord(origin, { title: 'B' }, telefono)
    const copy = structuredCloneViaJson(origin)
    mergeRecord(origin, other)
    expect(origin).toEqual(copy)
  })
})

function structuredCloneViaJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
