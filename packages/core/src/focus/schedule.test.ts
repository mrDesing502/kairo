import { describe, expect, it } from 'vitest'
import { createRecord, type AnyRec } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import type { FocusDay } from './focus.js'
import {
  blocksFor,
  calendarEventSchema,
  DEFAULT_SCHEDULE,
  editSchedule,
  readSchedule,
  SCHEDULE_ID,
  type Block,
  type CalendarEvent,
  type ScheduleConfig,
} from './schedule.js'

const MONDAY = '2026-12-28'
const SATURDAY = '2027-01-02'
const CREATED = '2026-12-27T16:00:00.000Z'
const FREE: FocusDay = { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false }
const ACCEPTED: FocusDay = { ...FREE, optionalAccepted: true }

/** Hora de Guatemala como instante UTC. */
const at = (time: string, day = MONDAY) => new Date(`${day}T${time}:00.000-06:00`).toISOString()

let ids = 0
function meeting(startsAt: string, endsAt: string, patch: Partial<CalendarEvent['fields']> = {}): CalendarEvent {
  const fields = { title: 'Reunión', startsAt, endsAt, allDay: false, status: 'confirmado', ...patch }
  const record = createRecord('event', `ev${(ids += 1)}`, fields, createClock('pc', () => 1), CREATED)
  return calendarEventSchema.parse(record)
}

const day = (events: CalendarEvent[] = [], state = FREE, date = MONDAY, config = DEFAULT_SCHEDULE) =>
  blocksFor(date, config, events, state)
const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3))
const focused = (blocks: Block[]) =>
  blocks
    .filter((block) => block.kind === 'enfoque' && block.blocked)
    .reduce((sum, block) => sum + minutes(block.end) - minutes(block.start), 0)
const spans = (blocks: Block[], group: string) =>
  blocks
    .filter((block) => block.id.split('/')[0] === group)
    .map((block) => `${block.start}-${block.end} ${block.kind}${block.blocked ? ' x' : ''}`)
const assertValid = (blocks: Block[]) => {
  expect(new Set(blocks.map((block) => block.id)).size).toBe(blocks.length)
  blocks.forEach((block, index) => {
    expect(block.start < block.end).toBe(true)
    expect(block.start >= (blocks[index - 1]?.end ?? '00:00')).toBe(true)
  })
}

describe('blocksFor', () => {
  it('un lunes suma 400 minutos de enfoque, 500 con el opcional, y un sábado 200', () => {
    expect(focused(day())).toBe(400)
    expect(focused(day([], ACCEPTED))).toBe(500)
    expect(focused(day([], FREE, SATURDAY))).toBe(200)
    assertValid(day())
  })

  it('expande cada bloque en pomodoros con su pausa bloqueada', () => {
    expect(spans(day(), 'enfoque-1')).toEqual(['06:30-07:20 enfoque x', '07:20-07:30 pausa x', '07:30-08:20 enfoque x'])
    expect(day().filter((block) => block.id.startsWith('enfoque-1/')).map((block) => block.id)).toEqual([
      'enfoque-1/1',
      'enfoque-1/2',
      'enfoque-1/3',
    ])
    expect(day().find((block) => block.id === 'desayuno')).toMatchObject({ kind: 'pausa', blocked: false })
    expect(day()[0]).toMatchObject({ kind: 'plan', start: '06:00', blocked: true })
  })

  it('el opcional sin aceptar sigue en la lista sin bloquear', () => {
    const optional = day().filter((block) => block.id.startsWith('enfoque-5/'))
    expect(optional).toHaveLength(3)
    expect(optional.every((block) => block.optional && !block.blocked)).toBe(true)
  })

  it('cambia a 25/5', () => {
    const config: ScheduleConfig = { ...DEFAULT_SCHEDULE, pomodoro: { focus: 25, rest: 5 } }
    const block = day([], FREE, MONDAY, config).filter((each) => each.id.startsWith('enfoque-1/'))
    expect(block.map((each) => minutes(each.end) - minutes(each.start))).toEqual([25, 5, 25, 5, 25, 5, 20])
  })

  it('un resto que no supera el descanso queda como pausa bloqueada', () => {
    const only = (end: string): ScheduleConfig => ({
      ...DEFAULT_SCHEDULE,
      weekday: [{ id: 'e', kind: 'enfoque', start: '08:00', end, blocked: true, optional: false }],
    })
    expect(spans(day([], FREE, MONDAY, only('08:55')), 'e')).toEqual(['08:00-08:50 enfoque x', '08:50-08:55 pausa x'])
    expect(spans(day([], FREE, MONDAY, only('09:05')), 'e')).toEqual(['08:00-08:50 enfoque x', '08:50-09:05 pausa x'])
  })

  it('una reunión parte un bloque y conserva los trozos de 25 minutos o más', () => {
    const blocks = day([meeting(at('07:00'), at('07:40'))])
    expect(spans(blocks, 'enfoque-1')).toEqual(['06:30-07:00 enfoque x', '07:40-08:20 enfoque x'])
    expect(blocks.find((block) => block.kind === 'reunion')).toMatchObject({ start: '07:00', end: '07:40', blocked: false })
    // El resto del día no se recorre.
    expect(spans(blocks, 'enfoque-2')).toEqual(spans(day(), 'enfoque-2'))
    assertValid(blocks)
  })

  it('los trozos menores de 25 minutos quedan libres', () => {
    const blocks = day([meeting(at('06:50'), at('08:00'))])
    expect(spans(blocks, 'enfoque-1')).toEqual(['06:30-06:50 libre', '08:00-08:20 libre'])
    assertValid(blocks)
  })

  it('de otros bloques conserva cualquier trozo', () => {
    const blocks = day([meeting(at('08:30'), at('08:45'))])
    expect(spans(blocks, 'desayuno')).toEqual(['08:20-08:30 pausa', '08:45-09:00 pausa'])
    assertValid(blocks)
  })

  it('una reunión que cubre un bloque entero lo quita', () => {
    const blocks = day([meeting(at('06:30'), at('08:20'))])
    expect(spans(blocks, 'enfoque-1')).toEqual([])
    assertValid(blocks)
  })

  it('une las reuniones solapadas y las muestra fuera del horario', () => {
    const blocks = day([meeting(at('21:00'), at('22:00')), meeting(at('21:30'), at('22:30'))])
    expect(blocks.filter((block) => block.kind === 'reunion').map((b) => `${b.start}-${b.end}`)).toEqual(['21:00-22:30'])
    assertValid(blocks)
  })

  it('una reunión que cruza medianoche afecta a los dos días', () => {
    const night = meeting(at('23:00'), at('07:00', '2026-12-29'))
    const first = day([night])
    const second = day([night], FREE, '2026-12-29')
    expect(first.at(-1)).toMatchObject({ kind: 'reunion', start: '23:00', end: '24:00' })
    expect(second[0]).toMatchObject({ kind: 'reunion', start: '00:00', end: '07:00' })
    expect(spans(second, 'enfoque-1')).toEqual(['07:00-07:50 enfoque x', '07:50-08:00 pausa x', '08:00-08:20 enfoque x'])
    expect(spans(second, 'plan')).toEqual([])
    assertValid(first)
    assertValid(second)
  })

  it('ignora las reuniones de todo el día y las canceladas', () => {
    const events = [
      meeting(at('00:00'), at('23:59'), { allDay: true }),
      meeting(at('07:00'), at('08:00'), { status: 'cancelado' }),
    ]
    expect(day(events)).toEqual(day())
  })

  it('en día libre solo quedan las reuniones, sin bloqueos', () => {
    const off = { ...FREE, dayOff: true }
    expect(day([], off)).toEqual([])
    expect(day([meeting(at('09:00'), at('10:00'))], off)).toMatchObject([{ kind: 'reunion', blocked: false }])
  })
})

describe('configuración', () => {
  const clock = createClock('pc', () => 1000)
  const stored = (fields: Record<string, unknown>): AnyRec => createRecord('settings', SCHEDULE_ID, fields, clock, CREATED)

  it('sin registro usa los valores por defecto', () => {
    expect(readSchedule(undefined)).toEqual(DEFAULT_SCHEDULE)
  })

  it.each([
    ['hora mal formada', { weekday: [{ id: 'a', kind: 'enfoque', start: '8', end: '09:00', blocked: true, optional: false }] }],
    ['fin antes del inicio', { weekday: [{ id: 'a', kind: 'enfoque', start: '10:00', end: '09:00', blocked: true, optional: false }] }],
    [
      'bloques solapados',
      {
        weekday: [
          { id: 'a', kind: 'enfoque', start: '08:00', end: '10:00', blocked: true, optional: false },
          { id: 'b', kind: 'enfoque', start: '09:00', end: '11:00', blocked: true, optional: false },
        ],
      },
    ],
    ['pomodoro no positivo', { pomodoro: { focus: 0, rest: 0 } }],
    ['destinos mal formados', { blockedTargets: 'todo' }],
  ])('con %s usa el valor por defecto', (_name, fields) => {
    expect(readSchedule(stored(fields))).toEqual(DEFAULT_SCHEDULE)
  })

  it('un campo inválido no descarta los demás', () => {
    const config = readSchedule(stored({ pomodoro: { focus: 25, rest: 5 }, weekend: 'x' }))
    expect(config.pomodoro).toEqual({ focus: 25, rest: 5 })
    expect(config.weekend).toEqual(DEFAULT_SCHEDULE.weekend)
  })

  it('guarda solo lo que cambia', () => {
    const at = { clock, createdAt: CREATED }
    expect(editSchedule(undefined, { pomodoro: { focus: 50, rest: 10 } }, at)).toBeNull()
    const record = editSchedule(undefined, { pomodoro: { focus: 25, rest: 5 } }, at)
    expect(record).toMatchObject({ kind: 'settings', id: SCHEDULE_ID })
    expect(Object.keys(record?.fields ?? {})).toEqual(['pomodoro'])
  })

  it('los destinos por defecto no incluyen WhatsApp', () => {
    const { pc, mac, telefono } = DEFAULT_SCHEDULE.blockedTargets
    expect(mac).toEqual(['youtube', 'instagram', 'facebook', 'tiktok', 'twitter', 'snapchat', 'reddit'])
    expect(pc).toEqual([...mac, 'discord', 'telegram', 'steam', 'juegos'])
    expect(telefono).toEqual([...mac, 'juegos'])
  })
})
