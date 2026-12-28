import { describe, expect, it } from 'vitest'
import { recordEnvelopeSchema } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import { editPreferences, PREFERENCES_ID, readPreferences } from './preferences.js'

const writer = { clock: createClock('pc', () => 1000), createdAt: '2026-12-27T16:00:00.000Z' }
const at = '2026-12-27T16:00:00.000Z'

function saved(...args: Parameters<typeof editPreferences>) {
  const record = editPreferences(...args)
  if (!record) throw new Error('no se guardó')
  return record
}

describe('resumen de preferencias', () => {
  it('sin registro o dañado está vacío', () => {
    expect(readPreferences(undefined)).toEqual({ summary: '', approvedAt: null })
    const record = saved(undefined, { summary: 'a', approvedAt: at }, writer)
    const damaged = { ...record, fields: { summary: 'x'.repeat(2001), approvedAt: 'ayer' } }
    expect(readPreferences(damaged)).toEqual({ summary: '', approvedAt: null })
  })

  it('guarda, cambia y vacía en settings:preferencias', () => {
    const record = saved(undefined, { summary: 'breve', approvedAt: at }, writer)
    expect(record).toMatchObject({ kind: 'settings', id: PREFERENCES_ID })
    expect(PREFERENCES_ID).toBe('settings:preferencias')
    expect(recordEnvelopeSchema.safeParse(record).success).toBe(true)
    const empty = saved(record, { summary: '', approvedAt: null }, writer)
    expect(readPreferences(empty)).toEqual({ summary: '', approvedAt: null })
    expect(editPreferences(undefined, { summary: '', approvedAt: null }, writer)).toBeNull()
  })

  it('no acepta más de 2000 caracteres', () => {
    expect(() => editPreferences(undefined, { summary: 'x'.repeat(2001) }, writer)).toThrow()
    expect(editPreferences(undefined, { summary: 'x'.repeat(2000) }, writer)).not.toBeNull()
  })
})
