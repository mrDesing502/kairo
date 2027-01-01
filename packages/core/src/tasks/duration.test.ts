import { describe, expect, it } from 'vitest'
import { parseCommand, type Command } from './command.js'
import { durationText, readDuration } from './duration.js'

// Domingo 2026-12-27, 10:00 en Guatemala.
const NOW = new Date('2026-12-27T16:00:00.000Z')

type Draft = Extract<Command, { kind: 'crear' }>['draft']
const draft = (text: string): Draft => {
  const command = parseCommand(text, NOW)
  if (command.kind !== 'crear') throw new Error(`No crea: ${text} → ${command.kind}`)
  return command.draft
}

describe('duración al crear', () => {
  it.each<[string, string, number]>([
    ['anota informe 2 horas', 'informe', 120],
    ['anota informe 2 h', 'informe', 120],
    ['anota informe 2h', 'informe', 120],
    ['anota informe 1 hora y media', 'informe', 90],
    ['anota informe hora y media', 'informe', 90],
    ['anota informe media hora', 'informe', 30],
    ['anota informe un cuarto de hora', 'informe', 15],
    ['anota informe 1 h 30', 'informe', 90],
    ['anota informe 1h30', 'informe', 90],
    ['anota informe 1 hora 30 minutos', 'informe', 90],
    ['anota informe dos horas y media', 'informe', 150],
    ['anota informe 1440 minutos', 'informe', 1440],
    ['anota informe, 45 min.', 'informe', 45],
    ['anota estudiar por 2 horas', 'estudiar', 120],
    ['anota vigilar el horno durante 20 minutos', 'vigilar el horno', 20],
    ['anota reunión de 2 horas', 'reunión de 2 horas', 120],
    ['anota reunión de hora y media', 'reunión de hora y media', 90],
    ['urgente preparar la cena 40 minutos', 'preparar la cena', 40],
  ])('%s', (text, title, estimateMinutes) => {
    expect(draft(text)).toMatchObject({ title, estimateMinutes })
  })

  it('convive con fecha, hora, repetición, urgencia, equipo y aviso', () => {
    expect(draft('anota llamar a Ana 15 min mañana')).toMatchObject({
      title: 'llamar a Ana', estimateMinutes: 15, dueOn: '2026-12-28',
    })
    expect(draft('anota llamar a Ana mañana 15 minutos')).toMatchObject({
      title: 'llamar a Ana', estimateMinutes: 15, dueOn: '2026-12-28',
    })
    expect(draft('anota llamar a Ana mañana a las 3 15 minutos')).toMatchObject({
      title: 'llamar a Ana', estimateMinutes: 15, dueTime: '15:00',
    })
    expect(draft('anota correr 30 minutos por la mañana')).toMatchObject({
      title: 'correr por la mañana', estimateMinutes: 30, dueOn: null,
    })
    expect(draft('anota sacar la basura 10 minutos cada lunes')).toMatchObject({
      title: 'sacar la basura', estimateMinutes: 10, repeat: { every: 'semana' },
    })
    expect(draft('urgente, para la Mac, revisar el diseño 1 hora mañana a las 3, avísame 15 minutos antes')).toEqual({
      title: 'revisar el diseño', estimateMinutes: 60, dueOn: '2026-12-28', dueTime: '15:00',
      priority: 1, assignee: 'mac', remindBefore: 15,
    })
    expect(draft('anota reunión de 2 horas mañana')).toMatchObject({
      title: 'reunión de 2 horas', estimateMinutes: 120, dueOn: '2026-12-28',
    })
  })

  it.each([
    'anota llamar en 2 horas',
    'anota llamar dentro de 2 horas',
    'anota tomar agua cada 2 horas',
    'anota tomar agua cada dos horas',
    'anota revisar lo de hace 2 horas',
    'anota salir 15 minutos antes',
    'anota informe mañana, avísame 15 minutos antes',
    'anota informe unos 30 minutos',
    'anota informe como 2 horas',
    'anota informe 1 o 2 horas',
    'anota informe treinta y cinco minutos',
    'anota informe más de 2 horas',
    'anota informe 1,5 horas',
    'anota informe 0 minutos',
    'anota informe 25 horas',
    'anota cita a las 15 horas',
    'anota revisar las últimas 2 horas',
    'anota reunión de 2 horas con Ana',
    'anota 2 horas',
    'anota 2 horas mañana',
    'anota estudiar 2 horas 15 minutos antes',
  ])('«%s» queda como antes', (text) => {
    expect(draft(text).estimateMinutes).toBeUndefined()
  })

  it('no se atasca con una entrada larga', () => {
    const started = Date.now()
    for (const piece of ['1 ', '1 h ', 'una hora y ', 'de ', 'mañana ']) {
      parseCommand(`anota ${piece.repeat(500)}`.slice(0, 500), NOW)
    }
    expect(Date.now() - started).toBeLessThan(2000)
  })
})

describe('respuesta a «¿cuánto le tomará?»', () => {
  it.each<[string, number]>([
    ['2 horas', 120], ['45', 45], ['quince', 15], ['hora y media', 90], ['1 h 30.', 90], ['por 20 min', 20],
  ])('%s', (text, minutes) => {
    expect(readDuration(text)).toBe(minutes)
  })

  it.each(['', 'qué sigue', '0', '2000', 'unos 30 minutos', 'en 2 horas', 'anota informe 2 horas'])(
    '«%s» no es una duración',
    (text) => expect(readDuration(text)).toBeNull(),
  )

  it('escribe la duración', () => {
    expect([15, 60, 90, 1440].map(durationText)).toEqual(['15 min', '1 h', '1 h 30 min', '24 h'])
  })
})

describe('órdenes de tiempo', () => {
  const read = (text: string) => parseCommand(text, NOW)

  it.each<[string, Command]>([
    ['empiezo informe', { kind: 'empezar', query: 'informe' }],
    ['Empiezo con el informe.', { kind: 'empezar', query: 'el informe' }],
    ['empieza informe', { kind: 'empezar', query: 'informe' }],
    ['comienzo la tarea de pagar la luz', { kind: 'empezar', query: 'pagar la luz' }],
    ['trabajo en el informe', { kind: 'empezar', query: 'el informe' }],
    ['paro', { kind: 'parar', query: '' }],
    ['paro informe', { kind: 'parar', query: 'informe' }],
    ['detén la tarea', { kind: 'parar', query: '' }],
    ['para la tarea', { kind: 'parar', query: '' }],
    ['para la tarea informe', { kind: 'parar', query: 'informe' }],
    ['¿Cuánto llevo?', { kind: 'llevo' }],
    ['cuanto llevo', { kind: 'llevo' }],
    ['cambia la duración de informe a 30 minutos', { kind: 'duracion', query: 'informe', minutes: 30 }],
    ['pon la duración del informe en hora y media', { kind: 'duracion', query: 'informe', minutes: 90 }],
  ])('%s', (text, expected) => {
    expect(read(text)).toEqual(expected)
  })

  it.each(['¿empiezo informe?', '¿paro?', 'paro el enfoque', 'empiezo', 'cambia la duración de informe a mucho'])(
    '«%s» no hace nada',
    (text) => expect(read(text).kind).toBe('desconocido'),
  )

  it('no rompe las frases de antes', () => {
    expect(read('termina el enfoque')).toEqual({ kind: 'enfoque', action: 'terminar' })
    expect(read('Para la Mac, revisar el diseño')).toMatchObject({ kind: 'crear', draft: { assignee: 'mac' } })
    expect(read('recuérdame en 10 minutos')).toMatchObject({ kind: 'posponer' })
  })
})
