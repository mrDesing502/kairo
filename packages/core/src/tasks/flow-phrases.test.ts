import { describe, expect, it } from 'vitest'
import { readCodeOrder, readFlowPhrase } from './flow-phrases.js'
import { parseCommand } from './command.js'

describe('en <proyecto>, <pedido>', () => {
  it.each([
    ['en kairo, arregla el botón', 'kairo', 'arregla el botón'],
    ['En Mi Tienda: Cambia el TÍTULO', 'Mi Tienda', 'Cambia el TÍTULO'],
    ['en web, revisa esto: el menú, y el pie', 'web', 'revisa esto: el menú, y el pie'],
  ])('«%s»', (line, project, request) => {
    expect(readCodeOrder(line)).toEqual({ project, request, opus: false })
  })

  it.each(['en web, arregla el login con Opus', 'en web, arregla el login, con opus.'])('quita «con Opus»: «%s»', (line) => {
    expect(readCodeOrder(line)).toEqual({ project: 'web', request: 'arregla el login', opus: true })
  })

  it('admite pedidos de más de 500 caracteres', () => {
    expect(readCodeOrder(`en web, ${'x'.repeat(3000)}`)?.request).toHaveLength(3000)
  })

  it.each([
    'en 10 minutos', 'en web arregla el login', '¿en web, qué falta?', 'en web, ¿arreglas el login?', 'en web, qué falta?',
    'en web,', 'en web, con opus', 'anota en web, algo',
  ])('«%s» no es un encargo', (line) => {
    expect(readCodeOrder(line)).toBeNull()
  })
})

describe('frases del flujo', () => {
  it.each([
    ['cómo va el trabajo', 'ver'], ['¿Cómo va el trabajo?', 'ver'], ['y como va el trabajo', 'ver'],
    ['sigue con el trabajo', 'seguir'], ['Sigue con el trabajo.', 'seguir'], ['deja el trabajo', 'dejar'],
  ])('«%s»', (line, action) => {
    expect(readFlowPhrase(line)).toBe(action)
  })

  it.each(['¿deja el trabajo?', '¿sigue con el trabajo?', 'trabajo en el informe', 'deja de contar', 'qué sigue', 'deja el trabajo para mañana'])(
    '«%s» no es del flujo',
    (line) => {
      expect(readFlowPhrase(line)).toBeNull()
    },
  )

  it('las frases de siempre se entienden igual', () => {
    const now = new Date('2026-12-30T16:00:00.000Z')
    expect(parseCommand('trabajo en el informe', now)).toMatchObject({ kind: 'empezar' })
    expect(parseCommand('deja de contar', now)).toMatchObject({ kind: 'parar' })
    expect(parseCommand('qué sigue', now)).toMatchObject({ kind: 'siguiente' })
    expect(parseCommand('en 10 minutos', now)).toMatchObject({ kind: 'posponer' })
  })
})

describe('palabra de activación y «por favor»', () => {
  it.each([
    ['Kairo, en gestia, arregla el botón', 'gestia', 'arregla el botón'],
    ['oye Kairo en gestia: Cambia el TÍTULO', 'gestia', 'Cambia el TÍTULO'],
    ['por favor, en gestia, arregla el botón', 'gestia', 'arregla el botón'],
    ['Kairo, por favor, en gestia, primera línea\nSegunda LÍNEA', 'gestia', 'primera línea\nSegunda LÍNEA'],
    ['en kairo, arregla el login', 'kairo', 'arregla el login'],
    ['Kairo, en kairo, arregla el login', 'kairo', 'arregla el login'],
  ])('«%s»', (line, project, request) => {
    expect(readCodeOrder(line)).toEqual({ project, request, opus: false })
  })

  it.each([
    ['oye Kairo, cómo va el trabajo', 'ver'],
    ['Kairo, ¿cómo va el trabajo?', 'ver'],
    ['por favor, deja el trabajo', 'dejar'],
    ['Kairo, por favor, sigue con el trabajo', 'seguir'],
  ])('«%s»', (line, action) => {
    expect(readFlowPhrase(line)).toBe(action)
  })

  it('una pregunta con la palabra de activación sigue sin ser orden', () => {
    expect(readFlowPhrase('Kairo, ¿dejas el trabajo?')).toBeNull()
    expect(readFlowPhrase('Kairo, ¿deja el trabajo?')).toBeNull()
    expect(readCodeOrder('Kairo, en gestia, qué falta?')).toBeNull()
  })
})
