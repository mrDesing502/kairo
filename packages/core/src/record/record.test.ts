import { describe, expect, it } from 'vitest'
import { createRecord, editRecord, recordEnvelopeSchema, type AnyRec } from './record.js'
import { compareStamps, createClock } from './stamp.js'

type Fields = { title: string; notes: string | null; tags: string[]; meta: { a: number; b: number } }

const CREATED = '2026-12-27T16:00:00.000Z'
const fields: Fields = { title: 'Llamar', notes: null, tags: ['x'], meta: { a: 1, b: 2 } }
const clockAt = (ms: number, device = 'pc') => createClock(device, () => ms)

describe('createRecord', () => {
  it('sella todos los campos', () => {
    const rec = createRecord('task', 't1', fields, clockAt(1000), CREATED)
    expect(rec).toMatchObject({ kind: 'task', id: 't1', createdAt: CREATED, fields })
    expect(Object.keys(rec.stamps).sort()).toEqual(Object.keys(fields).sort())
  })

  it('omite los campos undefined, que JSON perdería', () => {
    const rec = createRecord<{ a: number; b?: number }>('task', 't1', { a: 1, b: undefined }, clockAt(1000), CREATED)
    expect(Object.keys(rec.fields)).toEqual(['a'])
    expect(Object.keys(rec.stamps)).toEqual(['a'])
  })
})

describe('editRecord', () => {
  const clock = clockAt(1000)
  const rec = createRecord('task', 't1', fields, clock, CREATED)

  it('sella solo lo que cambia', () => {
    const next = editRecord(rec, { title: 'Otro', notes: null }, clock)
    expect(compareStamps(next.stamps.title, rec.stamps.title)).toBe(1)
    expect(next.stamps.notes).toBe(rec.stamps.notes)
    expect(next.fields.title).toBe('Otro')
    expect(rec.fields.title).toBe('Llamar')
  })

  it('compara por valor: listas y objetos iguales no se sellan', () => {
    expect(editRecord(rec, { tags: ['x'], meta: { b: 2, a: 1 } }, clock)).toBe(rec)
    expect(editRecord(rec, { tags: ['y'] }, clock).stamps.tags).not.toBe(rec.stamps.tags)
  })

  it('ignora undefined en el cambio', () => {
    expect(editRecord(rec, { title: undefined }, clock)).toBe(rec)
  })

  it('el sello nuevo supera al anterior aunque el reloj no lo haya observado', () => {
    const remote = createRecord('task', 't1', fields, clockAt(9_000_000, 'telefono'), CREATED)
    const next = editRecord(remote, { title: 'Nuevo' }, clockAt(1000))
    expect(compareStamps(next.stamps.title, remote.stamps.title)).toBe(1)
  })
})

describe('recordEnvelopeSchema', () => {
  const valid = createRecord('task', 't1', fields, clockAt(1000), CREATED)

  it('acepta un registro propio y su tipo encaja con AnyRec', () => {
    const parsed: AnyRec = recordEnvelopeSchema.parse(JSON.parse(JSON.stringify(valid)))
    expect(parsed).toEqual(valid)
  })

  const stamp = '000000000001000-000000-pc'
  it.each<[string, Record<string, unknown>]>([
    ['kind desconocido', { kind: 'otro' }],
    ['id vacío', { id: '' }],
    ['id demasiado largo', { id: 'x'.repeat(201) }],
    ['createdAt sin zona', { createdAt: '2026-12-27T16:00:00.000' }],
    ['createdAt con desfase', { createdAt: '2026-12-27T10:00:00.000-06:00' }],
    ['createdAt sin milisegundos', { createdAt: '2026-12-27T16:00:00Z' }],
    ['falta un sello', { fields: { a: 1, b: 2 }, stamps: { a: stamp } }],
    ['sobra un sello', { fields: { a: 1 }, stamps: { a: stamp, b: stamp } }],
    ['mismas cantidades, otras claves', { fields: { a: 1 }, stamps: { b: stamp } }],
    ['clave heredada como sello', { fields: { constructor: 1 }, stamps: {} }],
    ['sello con formato malo', { fields: { a: 1 }, stamps: { a: '1-0-pc' } }],
    ['valor que no es JSON', { fields: { a: Number.NaN }, stamps: { a: stamp } }],
    ['fields no es un objeto', { fields: [], stamps: {} }],
  ])('rechaza: %s', (_name, change) => {
    expect(recordEnvelopeSchema.safeParse({ ...valid, ...change }).success).toBe(false)
  })
})
