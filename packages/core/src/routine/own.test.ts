import { describe, expect, it } from 'vitest'
import { parseCommand } from '../tasks/command.js'
import { isRoutineStep, isValidRoutineName, readRoutineRequest, routineKey, splitRoutineSteps } from './own.js'

// Lunes 28 de diciembre de 2026, 7:00 en Guatemala.
const NOW = new Date('2026-12-28T13:00:00.000Z')
const action = (text: string) => {
  const command = parseCommand(text, NOW)
  return command.kind === 'rutina' ? command.action : command.kind
}

describe('frases fijas', () => {
  it.each([
    ['Buenos días', 'saludo'],
    ['Kairo, inicia mi día.', 'saludo'],
    ['empieza mi día, por favor', 'saludo'],
    ['buenas noches', 'cierre'],
    ['Cierra mi día', 'cierre'],
    ['mis prioridades', 'prioridades'],
    ['mis sugerencias', 'sugerencias'],
    ['¿Cómo está el clima?', 'clima'],
    ['qué clima hace', 'clima'],
    ['Oye Kairo, el clima', 'clima'],
  ])('«%s» → %s', (text, expected) => expect(action(text)).toBe(expected))

  it.each(['buenos días a todos', '¿buenas noches?', '¿mis prioridades?', 'inicia mi día de mañana', 'el clima de mañana'])(
    '«%s» no es una frase fija',
    (text) => expect(action(text)).toBe('desconocido'),
  )

  it('con «anota» sigue creando', () => {
    expect(parseCommand('anota buenas noches a mamá', NOW)).toMatchObject({ kind: 'crear', draft: { title: 'buenas noches a mamá' } })
  })
})

describe('frases de gestión', () => {
  it.each([
    'cuando diga modo estudio: empiezo leer, qué sigue',
    'Cuando digo modo estudio: empiezo leer, qué sigue',
    'Kairo, por favor cada vez que diga modo estudio: empiezo leer, qué sigue',
  ])('«%s» crea', (line) => {
    expect(readRoutineRequest(line)).toEqual({ kind: 'crear', name: 'modo estudio', definition: 'empiezo leer, qué sigue' })
  })

  it('solo los primeros dos puntos separan el nombre', () => {
    expect(readRoutineRequest('cuando diga alba: anota correr a las 7:30')).toMatchObject({ definition: 'anota correr a las 7:30' })
  })

  it('lista, borra y deja', () => {
    expect(readRoutineRequest('¿mis rutinas?')).toEqual({ kind: 'listar' })
    expect(readRoutineRequest('Kairo, borra la rutina Modo Estudio.')).toEqual({ kind: 'borrar', name: 'Modo Estudio' })
    expect(readRoutineRequest('deja la rutina')).toEqual({ kind: 'dejar' })
    expect(readRoutineRequest('cancela la rutina, por favor')).toEqual({ kind: 'dejar' })
  })

  it.each(['cuando diga hola', 'anota cuando diga x: y', '¿borra la rutina x?', '¿deja la rutina?'])('«%s» no lo es', (line) => {
    expect(readRoutineRequest(line)).toBeNull()
  })

  it('el nombre se compara sin tildes, mayúsculas, puntuación, «Kairo» ni «por favor»', () => {
    expect(routineKey('Kairo, MODO Estudió, por favor.')).toBe(routineKey('modo estudio'))
  })
})

describe('pasos permitidos', () => {
  it.each([
    'qué sigue', 'anota leer 1 hora', 'empiezo leer', 'paro', 'organiza mi día', 'ayúdame a planear mi día',
    'pospón leer 10 minutos', 'dame 5 minutos', 'buenos días', '/iniciar-dia', '/cierre', '/prioridades', '/plan',
    '/plan reajustar', '/plan proponer', '/clima', '/sugerencias', '/lista', '/enfoque', '/enfoque aceptar', '/sync',
  ])('permite «%s»', (step) => expect(isRoutineStep(step, NOW)).toBe(true))

  it.each([
    '', 'modo estudio', 'en 10 minutos', 'mañana', 'ayúdame a planear mi día con Opus', 'divide el informe con Opus',
    'avísame 15 minutos antes', 'en kairo, arregla el login', 'sigue con el trabajo', 'cómo va el trabajo',
    'deja el trabajo', '/commit @kairo x', '/push @kairo', '/ejecutar @kairo npm test', '/pedir algo', '/aprobar', '/confirmar 1',
    '/carpetas', '/entrar', '/salir', '/clima quitar', '/sugerencias aceptar 1', '/archivar x', '/rutinas', 'mis rutinas',
    'deja la rutina', 'borra la rutina x', 'cuando diga x: qué sigue',
  ])('prohíbe «%s»', (step) => expect(isRoutineStep(step, NOW)).toBe(false))
})

describe('separar pasos', () => {
  const split = (text: string) => splitRoutineSteps(text, NOW)

  it.each([
    ['empiezo leer, qué sigue', ['empiezo leer', 'qué sigue']],
    ['empiezo leer y luego qué sigue', ['empiezo leer', 'qué sigue']],
    ['empiezo leer luego qué sigue, luego /lista', ['empiezo leer', 'qué sigue', '/lista']],
    ['anota pan, leche y huevos; qué sigue;', ['anota pan, leche y huevos', 'qué sigue']],
    ['recuérdame llamar a Ana mañana a las 3, 15 minutos antes', ['recuérdame llamar a Ana mañana a las 3, 15 minutos antes']],
    ['recuérdame llamar a Ana a las 3, avísame 15 minutos antes, qué sigue', ['recuérdame llamar a Ana a las 3, avísame 15 minutos antes', 'qué sigue']],
    ['anota informe 1,5 horas, qué sigue', ['anota informe 1,5 horas', 'qué sigue']],
    ['anota llamar a Ana luego de comer', ['anota llamar a Ana luego de comer']],
  ])('«%s»', (text, steps) => expect(split(text)).toEqual({ ok: true, steps }))

  it.each([
    ['qué sigue, bailar', 'bailar'],
    ['bailar, qué sigue', 'bailar'],
    ['anota x, /push @kairo', '/push @kairo'],
    ['qué sigue; en kairo, arregla el login', 'en kairo, arregla el login'],
    ['anota x, deja el trabajo', 'deja el trabajo'],
    ['ayúdame a planear mi día, con opus', 'con opus'],
  ])('«%s» falla en «%s»', (text, step) => expect(split(text)).toEqual({ ok: false, step }))
})

describe('nombres', () => {
  it.each(['modo estudio', 'a trabajar', 'rutina 2'])('vale «%s»', (name) => expect(isValidRoutineName(name, NOW)).toBe(true))

  it.each([
    'a', 'x'.repeat(61), '123', '/modo', 'qué sigue', 'buenos días', 'sí', 'Si.', 'no', 'no sé', '30 minutos', 'media hora',
    'cómo va el trabajo', 'en casa, descanso', 'mis rutinas', 'deja la rutina', '!!',
  ])('no vale «%s»', (name) => expect(isValidRoutineName(name, NOW)).toBe(false))
})
