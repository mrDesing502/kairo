import { describe, expect, it } from 'vitest'
import { interpret } from './interpret'

// Miércoles 30 de diciembre de 2026, 10:00 en Guatemala.
const now = new Date('2026-12-30T16:00:00.000Z')
const read = (text: string, withoutDate = false) => interpret(text, now, withoutDate)

describe('texto a tarea', () => {
  it.each([
    'Llamar a Carlos mañana a las 3',
    'Anota llamar a Carlos mañana a las 3',
  ])('reconoce la fecha en «%s»', (text) => {
    expect(read(text)).toMatchObject({ ok: true, draft: { dueOn: '2026-12-31', dueTime: '15:00' } })
  })

  it('quitar la fecha guarda el texto literal completo', () => {
    expect(read('  Llamar a Carlos mañana a las 3 ', true)).toEqual({
      ok: true,
      draft: { title: 'Llamar a Carlos mañana a las 3' },
    })
  })

  it.each(['qué sigue', 'Comprar café', '???', 'Terminé el informe'])('«%s» no se pierde', (text) => {
    const result = read(text)
    expect(result?.ok).toBe(true)
    if (result?.ok) expect(result.draft.title.length).toBeGreaterThan(0)
  })

  it('respeta «urgente»', () => {
    expect(read('urgente pagar la luz')).toMatchObject({ draft: { title: 'pagar la luz', priority: 1 } })
  })

  it('vacío no es nada', () => expect(read('   ')).toBeNull())

  it('avisa si pasa de 200 caracteres', () => {
    for (const text of ['a'.repeat(201), `anota ${'b'.repeat(600)}`]) {
      expect(read(text)).toMatchObject({ ok: false, message: expect.stringContaining('200') })
    }
    expect(read('a'.repeat(200))?.ok).toBe(true)
  })
})
