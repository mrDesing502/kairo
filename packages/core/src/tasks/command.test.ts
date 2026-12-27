import { describe, expect, it } from 'vitest'
import { parseCommand, type Command } from './command.js'

// Domingo 2026-12-27, 10:00 en Guatemala.
const NOW = new Date('2026-12-27T16:00:00.000Z')

type Draft = Extract<Command, { kind: 'crear' }>['draft']
const crear = (title: string, extra: Partial<Draft> = {}): Command => ({
  kind: 'crear',
  draft: { title, dueOn: null, dueTime: null, ...extra },
})
const enfoque = (action: Extract<Command, { kind: 'enfoque' }>['action']): Command => ({ kind: 'enfoque', action })
const permiso = (minutes: number, target: string | null = null, reason = ''): Command => ({
  kind: 'permiso',
  target,
  minutes,
  reason,
})
const desconocido = (text: string): Command => ({ kind: 'desconocido', text })

const check = (cases: [string, Command][]) =>
  it.each(cases)('%s', (text, expected) => {
    expect(parseCommand(text, NOW)).toEqual(expected)
  })

describe('tabla del plan', () => {
  check([
    ['Anota pagar el hosting mañana', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['Recuérdame llamar a Carlos el viernes a las tres', crear('llamar a Carlos', { dueOn: '2027-01-01', dueTime: '15:00' })],
    ['Para la Mac, revisar el diseño de Gestia', crear('revisar el diseño de Gestia', { assignee: 'mac' })],
    ['Urgente, responder el correo del cliente', crear('responder el correo del cliente', { priority: 1 })],
    ['Anota comprar café pasado mañana', crear('comprar café', { dueOn: '2026-12-29' })],
    ['Anota correr mañana por la mañana', crear('correr', { dueOn: '2026-12-28' })],
    ['Anota preparar el plan de la mañana', crear('preparar el plan de la mañana')],
    ['¿Qué sigue?', { kind: 'siguiente' }],
    ['que sigue', { kind: 'siguiente' }],
    ['¿Qué tengo para hoy?', { kind: 'listar', scope: 'hoy' }],
    ['Terminé pagar el hosting', { kind: 'completar', query: 'pagar el hosting' }],
    ['pagar la luz', desconocido('pagar la luz')],
    ['Dame 5 minutos', permiso(5)],
    ['Necesito YouTube para GeoReport', permiso(15, 'youtube', 'GeoReport')],
    ['Termina el enfoque', enfoque('terminar')],
    ['Hoy es día libre', enfoque('dia_libre')],
  ])
})

describe('frases de dictado del plan', () => {
  check([
    ['Para el teléfono, subir las fotos el lunes', crear('subir las fotos', { assignee: 'telefono', dueOn: '2026-12-28' })],
    ['Anota arreglar el login de GeoReport', crear('arreglar el login de GeoReport')],
  ])
})

describe('dictado sin tildes, sin signos y con mayúsculas o puntuación', () => {
  check([
    ['anota pagar el hosting manana', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['ANOTA PAGAR EL HOSTING MAÑANA.', crear('PAGAR EL HOSTING', { dueOn: '2026-12-28' })],
    ['Anota, pagar el hosting mañana!', crear('pagar el hosting', { dueOn: '2026-12-28' })],
    ['recuerdame llamar a carlos el viernes a las 3.', crear('llamar a carlos', { dueOn: '2027-01-01', dueTime: '15:00' })],
    ['Kairo, recuérdame que llame a Ana mañana', crear('llame a Ana', { dueOn: '2026-12-28' })],
    ['para la mac revisar el diseño de Gestia', crear('revisar el diseño de Gestia', { assignee: 'mac' })],
    ['urgente responder el correo del cliente.', crear('responder el correo del cliente', { priority: 1 })],
    ['anota comprar cafe pasado manana', crear('comprar cafe', { dueOn: '2026-12-29' })],
    ['QUE SIGUE.', { kind: 'siguiente' }],
    ['que tengo para hoy', { kind: 'listar', scope: 'hoy' }],
    ['Muestra todas mis tareas.', { kind: 'listar', scope: 'todas' }],
    ['termine pagar el hosting.', { kind: 'completar', query: 'pagar el hosting' }],
    ['Ya terminé con el informe', { kind: 'completar', query: 'el informe' }],
    ['dame cinco minutos.', permiso(5)],
    ['necesito youtube para GeoReport.', permiso(15, 'youtube', 'GeoReport')],
    ['termina el enfoque.', enfoque('terminar')],
    ['Pausa el enfoque', enfoque('pausar')],
    ['reanuda el enfoque', enfoque('reanudar')],
    ['hoy es dia libre', enfoque('dia_libre')],
  ])
})

describe('fechas y horas', () => {
  check([
    ['Anota llamar a las 8', crear('llamar', { dueOn: '2026-12-28', dueTime: '08:00' })],
    ['Anota llamar a las 11', crear('llamar', { dueOn: '2026-12-27', dueTime: '11:00' })],
    ['Anota llamar a las 12', crear('llamar', { dueOn: '2026-12-27', dueTime: '12:00' })],
    ['Anota llamar a las 6', crear('llamar', { dueOn: '2026-12-27', dueTime: '18:00' })],
    ['Anota llamar a las 10', crear('llamar', { dueOn: '2026-12-28', dueTime: '10:00' })],
    ['Anota llamar a la una', crear('llamar', { dueOn: '2026-12-27', dueTime: '13:00' })],
    ['Anota llamar mañana a las 3 de la mañana', crear('llamar', { dueOn: '2026-12-28', dueTime: '03:00' })],
    ['Anota llamar a las siete de la noche', crear('llamar', { dueOn: '2026-12-27', dueTime: '19:00' })],
    ['Anota llamar mañana a las tres y media', crear('llamar', { dueOn: '2026-12-28', dueTime: '15:30' })],
    ['Anota llamar a las 3:00 p.m.', crear('llamar', { dueOn: '2026-12-27', dueTime: '15:00' })],
    ['Anota llamar a las 9:30 el lunes', crear('llamar', { dueOn: '2026-12-28', dueTime: '09:30' })],
    ['Anota llamar mañana por la noche a las 8', crear('llamar', { dueOn: '2026-12-28', dueTime: '20:00' })],
    ['Anota llamar el domingo a las 8', crear('llamar', { dueOn: '2027-01-03', dueTime: '08:00' })],
    ['Anota llamar hoy', crear('llamar', { dueOn: '2026-12-27' })],
    ['Anota pagar el 5 de enero', crear('pagar', { dueOn: '2027-01-05' })],
    ['Anota pagar para el viernes', crear('pagar', { dueOn: '2027-01-01' })],
    ['Recuérdame mañana llamar a Ana', crear('llamar a Ana', { dueOn: '2026-12-28' })],
    ['Recuérdame el viernes, llamar a Ana', crear('llamar a Ana', { dueOn: '2027-01-01' })],
  ])
})

describe('el título no se daña', () => {
  // Una fecha solo se quita al final (o al principio, ante un verbo) y nunca si completa a un nombre («del lunes»).
  check([
    ['Anota revisar la reunión del lunes con Ana', crear('revisar la reunión del lunes con Ana')],
    ['Anota revisar la reunión del lunes', crear('revisar la reunión del lunes')],
    ['Anota revisar la reunión del lunes a las 3', crear('revisar la reunión del lunes a las 3')],
    ['Anota preparar el plan de la mañana a las 8', crear('preparar el plan de la mañana a las 8')],
    ['Anota limpiar cada viernes a las 3', crear('limpiar cada viernes a las 3')],
    ['Anota revisar las notas de ayer y de hoy', crear('revisar las notas de ayer y de hoy')],
    ['Anota limpiar cada viernes', crear('limpiar cada viernes')],
    ['Anota correr por la mañana', crear('correr por la mañana')],
    ['Anota pagar el 30 de febrero', crear('pagar el 30 de febrero')],
    ['Anota llamar a las 25:00', crear('llamar a las 25:00')],
    ['Anota llevar a las 3 niñas', crear('llevar a las 3 niñas')],
    ['Anota comprar cable para la Mac', crear('comprar cable para la Mac')],
    ['Anota dame 5 minutos', crear('dame 5 minutos')],
    ['Anota terminé el informe', crear('terminé el informe')],
    ['Anota qué sigue', crear('qué sigue')],
  ])
})

describe('permisos', () => {
  check([
    ['Necesito YouTube', permiso(15, 'youtube')],
    ['Dame 10 minutos de YouTube', permiso(10, 'youtube')],
    ['Necesito Instagram 20 minutos para publicar', permiso(20, 'instagram', 'publicar')],
    ['Dame un minuto', permiso(1)],
    ['Dame media hora', permiso(30)],
    ['Dame 90 minutos', permiso(60)],
    ['Dame 0 minutos', desconocido('Dame 0 minutos')],
  ])
})

describe('ante la duda, desconocido', () => {
  it.each([
    '',
    'Anota',
    'Anota mañana',
    'Urgente',
    'Para la Mac',
    '¿Terminé pagar el hosting?',
    'no terminé el informe',
    'terminar el informe',
    'completa el formulario',
    'necesito leche para el café',
    'necesito 30 minutos para terminar el informe',
    'dame 5 minutos de tu tiempo',
    '¿Hoy es día libre?',
    'mañana es día libre',
    `Anota ${'a'.repeat(201)}`,
  ])('«%s»', (text) => {
    expect(parseCommand(text, NOW)).toEqual(desconocido(text))
  })
})

describe('zona de Guatemala', () => {
  it('a las 23:30, «mañana» es el día siguiente de Guatemala, no el de UTC', () => {
    const late = new Date('2026-12-28T05:30:00.000Z')
    expect(parseCommand('Anota pagar mañana', late)).toEqual(crear('pagar', { dueOn: '2026-12-28' }))
    expect(parseCommand('Anota pagar el lunes', late)).toEqual(crear('pagar', { dueOn: '2026-12-28' }))
    expect(parseCommand('Anota pagar a las 8', late)).toEqual(crear('pagar', { dueOn: '2026-12-28', dueTime: '08:00' }))
  })
})
