import { describe, expect, it } from 'vitest'
import { dueLabel, greeting, todayLabel } from './format'

// Guatemala es UTC-6.
const at = (local: string) => new Date(`${local}-06:00`)

describe('saludo y fechas', () => {
  it.each([
    ['04:59', 'Buenas noches, señor'],
    ['05:00', 'Buenos días, señor'],
    ['11:59', 'Buenos días, señor'],
    ['12:00', 'Buenas tardes, señor'],
    ['18:59', 'Buenas tardes, señor'],
    ['19:00', 'Buenas noches, señor'],
  ])('a las %s', (time, expected) => {
    expect(greeting(at(`2026-12-30T${time}:00`))).toBe(expected)
  })

  it('escribe la fecha de hoy', () => {
    expect(todayLabel(at('2026-12-30T23:30:00'))).toBe('Miércoles 30 de diciembre')
  })

  it.each([
    [null, null, 'Sin fecha'],
    ['2026-12-30', null, 'Hoy'],
    ['2026-12-31', '15:00', 'Mañana, 3:00 p. m.'],
    ['2027-01-01', null, 'Viernes 1 de enero'],
    ['2027-01-04', '00:05', 'Lunes 4 de enero, 12:05 a. m.'],
    ['2026-12-30', '12:00', 'Hoy, 12:00 p. m.'],
    ['2028-01-04', null, 'Martes 4 de enero de 2028'],
  ])('fecha %s %s', (dueOn, dueTime, expected) => {
    expect(dueLabel(dueOn, dueTime, at('2026-12-30T10:00:00'))).toBe(expected)
  })

  it('añade el aviso anticipado solo si hay hora', () => {
    const now = at('2026-12-30T10:00:00')
    expect(dueLabel('2026-12-30', '15:00', now, 15)).toBe('Hoy, 3:00 p. m. · avisa 15 min antes')
    expect(dueLabel('2026-12-30', null, now, 15)).toBe('Hoy')
  })

  it('dice si se repite', () => {
    const now = new Date('2026-12-30T16:00:00.000Z')
    expect(dueLabel('2026-12-30', '15:00', now, 15, { every: 'semana' })).toBe(
      'Hoy, 3:00 p. m. · avisa 15 min antes · cada semana',
    )
    expect(dueLabel('2026-12-30', null, now, null, { every: 'mes', day: 30 })).toBe('Hoy · cada mes')
    expect(dueLabel(null, null, now, null, { every: 'dia' })).toBe('Sin fecha · cada día')
  })
})
