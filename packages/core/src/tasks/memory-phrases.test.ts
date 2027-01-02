import { describe, expect, it } from 'vitest'
import { isRoutineStep, isValidRoutineName, splitRoutineSteps } from '../routine/own.js'
import { parseCommand } from './command.js'
import { readMemoryPhrase } from './memory-phrases.js'

const now = new Date('2026-12-30T16:00:00.000Z')

describe('frases de la memoria', () => {
  it.each([
    ['qué sé de los pagos', 'los pagos'],
    ['¿Qué sé sobre Kairo?', 'Kairo'],
    ['que se de los pagos', 'los pagos'],
    ['Oye Kairo, qué sé de Dokploy, por favor', 'Dokploy'],
    ['¿Kairo, qué sé de Dokploy?', 'Dokploy'],
    ['por favor busca en mis notas Supabase', 'Supabase'],
    ['Busca en mis notas: el plan', 'el plan'],
  ])('«%s» consulta', (line, topic) => {
    expect(readMemoryPhrase(line)).toEqual({ kind: 'consultar', topic })
  })

  it.each([
    ['guarda en mi memoria: Usar pnpm  en Boost.', 'Usar pnpm  en Boost.'],
    ['Kairo, guarda en mi memoria, ¿vale la pena?', '¿vale la pena?'],
    ['por favor guarda en mi memoria : a: b', 'a: b'],
    ['guarda en mi memoria:', ''],
  ])('«%s» guarda', (line, text) => {
    expect(readMemoryPhrase(line)).toEqual({ kind: 'guardar', text })
  })

  it.each([
    'qué sigue', 'qué sé', 'qué sé de', 'que sea de día', 'busca en mis notasX', 'guarda en mi memoria el plan',
    '¿guarda en mi memoria: x?', 'anota guarda en mi memoria: x', 'en kairo, guarda en mi memoria: x',
  ])('«%s» no es de la memoria', (line) => expect(readMemoryPhrase(line)).toBeNull())

  it.each(['qué sé de los pagos', 'busca en mis notas pagos', 'guarda en mi memoria: x'])(
    '«%s» no choca con las frases de siempre ni entra en una rutina',
    (line) => {
      expect(parseCommand(line, now).kind).toBe('desconocido')
      expect(isRoutineStep(line, now)).toBe(false)
      expect(isValidRoutineName(line, now)).toBe(false)
      expect(splitRoutineSteps(`empiezo leer, ${line}`, now).ok).toBe(false)
    },
  )
})
