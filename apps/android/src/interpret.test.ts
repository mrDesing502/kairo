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

describe('duración y tiempo', () => {
  it('la duración sale del título y se guarda', () => {
    expect(read('informe 2 horas')).toMatchObject({ ok: true, draft: { title: 'informe', estimateMinutes: 120 } })
  })

  it.each([
    'empiezo informe', 'paro', 'cuánto llevo', 'cambia la duración de informe a 30 minutos',
    'organiza mi día', 'me atrasé', 'propón un plan', 'divide el informe',
  ])(
    '«%s» no se guarda como tarea: dice que aún no se puede aquí',
    (text) => {
      expect(read(text)).toMatchObject({ ok: false, message: expect.stringContaining('computadora') })
    },
  )
})

describe('flujo de trabajo', () => {
  it.each(['en kairo, arregla el login', 'en Mi Tienda: cambia el título', 'cómo va el trabajo', 'sigue con el trabajo', 'deja el trabajo'])(
    '«%s» solo va en la terminal',
    (text) => {
      expect(read(text)).toMatchObject({ ok: false, message: expect.stringContaining('terminal') })
    },
  )

  it.each(['en la tarde, comprar pan', 'en 2 horas, llamar a Ana', 'anota en kairo, arregla el login'])('«%s» sigue siendo tarea', (text) => {
    expect(read(text)?.ok).toBe(true)
  })
})

describe('rutinas', () => {
  it.each([
    'buenos días', 'buenas noches', 'mis prioridades', 'mis sugerencias', 'qué clima hace',
    'cuando diga modo estudio: empiezo leer, qué sigue', 'mis rutinas', 'borra la rutina modo estudio', 'deja la rutina',
  ])('«%s» solo va en la computadora', (text) => {
    expect(read(text)).toMatchObject({ ok: false, message: expect.stringContaining('computadora') })
  })

  it('con «anota» delante sigue siendo tarea', () => expect(read('anota buenas noches a mamá')?.ok).toBe(true))
})

describe('memoria', () => {
  it.each(['qué sé de los pagos', 'busca en mis notas Supabase', 'guarda en mi memoria: usar pnpm'])(
    '«%s» solo va en la computadora',
    (text) => {
      expect(read(text)).toMatchObject({ ok: false, message: expect.stringContaining('computadora') })
    },
  )
})
