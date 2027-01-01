import { describe, expect, it } from 'vitest'
import type { FocusPass } from '../focus/focus.js'
import type { CalendarEvent } from '../focus/schedule.js'
import { createClock } from '../record/stamp.js'
import { createTask, type Task, type TaskFields } from '../tasks/task.js'
import { buildBriefing, buildClosing, digestSchema, greetingFor } from './day.js'

const at = (time: string, day = '2026-12-28') => new Date(`${day}T${time}:00.000-06:00`)
const clock = createClock('pc', () => 1000)
let ids = 0
const task = (title: string, fields: Partial<TaskFields> = {}): Task =>
  createTask({ title, ...fields }, { id: `t${(ids += 1)}`, createdAt: at('05:00').toISOString(), clock })

const brief = (input: Partial<Parameters<typeof buildBriefing>[0]> = {}) =>
  buildBriefing({ now: at('07:00'), first: true, device: 'pc', tasks: [], events: [], digest: null, warnings: [], ...input })

const MORNING =
  'Buenos días, señor. Estoy ingresando a su agenda para ver qué tenemos que hacer el día de hoy'

describe('saludo', () => {
  it('el completo de la mañana es literal', () => {
    expect(greetingFor(at('07:00'), true)).toBe(MORNING)
  })

  it.each([
    ['05:00', 'Buenos días'],
    ['11:59', 'Buenos días'],
    ['12:00', 'Buenas tardes'],
    ['18:59', 'Buenas tardes'],
    ['19:00', 'Buenas noches'],
    ['04:59', 'Buenas noches'],
  ])('a las %s dice «%s»', (time, salute) => {
    expect(greetingFor(at(time), true)).toBe(MORNING.replace('Buenos días', salute))
    expect(greetingFor(at(time), false)).toBe(`${salute}, señor.`)
  })
})

describe('buildBriefing', () => {
  it('propone como máximo tres, en orden y solo las de este equipo', () => {
    const tasks = [
      task('normal'),
      task('vencida', { dueOn: '2026-12-27' }),
      task('del teléfono', { dueOn: '2026-12-27', assignee: 'telefono' }),
      task('de hoy', { dueOn: '2026-12-28' }),
      task('importante', { priority: 1 }),
      task('hecha', { status: 'hecha' }),
    ]
    expect(brief({ tasks }).proposals.map((each) => each.fields.title)).toEqual(['importante', 'vencida', 'de hoy'])
  })

  it('sin datos no inventa nada', () => {
    expect(brief()).toEqual({ greeting: MORNING, summary: ['No tiene tareas pendientes.'], proposals: [], warnings: [] })
  })

  it('resume pendientes, reuniones de hoy y el último resumen de correos', () => {
    const event = {
      kind: 'event',
      id: 'e1',
      createdAt: at('05:00').toISOString(),
      fields: {
        title: 'Cliente',
        startsAt: at('09:00').toISOString(),
        endsAt: at('10:00').toISOString(),
        allDay: false,
        status: 'confirmado',
      },
      stamps: {},
    } as unknown as CalendarEvent
    const digest = digestSchema.parse({
      createdAt: at('06:00').toISOString(),
      lines: ['Ana pide la cotización.'],
      suggestions: [],
      mode: 'simple',
    })
    const summary = brief({ tasks: [task('a', { dueOn: '2026-12-27' })], events: [event], digest }).summary.join('\n')
    expect(summary).toContain('1 tarea pendiente')
    expect(summary).toContain('1 vencida')
    expect(summary).toContain('09:00 Cliente')
    expect(summary).toContain('06:00')
    expect(summary).toContain('Ana pide la cotización.')
  })

  it('deja pasar los avisos', () => {
    expect(brief({ warnings: ['Sin conexión.'] }).warnings).toEqual(['Sin conexión.'])
  })
})

describe('buildClosing', () => {
  it('separa lo hecho hoy, lo pendiente y lo que pasa a mañana', () => {
    const tasks = [
      task('hecha hoy', { status: 'hecha', doneAt: at('23:30').toISOString() }),
      task('hecha ayer', { status: 'hecha', doneAt: at('23:30', '2026-12-27').toISOString() }),
      task('prioridad de hoy', { topOn: '2026-12-28' }),
      task('vence hoy', { dueOn: '2026-12-28', assignee: 'telefono' }),
      task('sin fecha'),
      task('archivada', { status: 'archivada', topOn: '2026-12-28' }),
    ]
    const pass = (day: string) => ({ createdAt: at('07:00', day).toISOString() }) as FocusPass
    const closing = buildClosing({
      day: '2026-12-28',
      tasks,
      focusMinutes: 42,
      passes: [pass('2026-12-27'), pass('2026-12-28')],
    })
    const titles = (list: Task[]) => list.map((each) => each.fields.title)
    expect(titles(closing.done)).toEqual(['hecha hoy'])
    expect(titles(closing.pending)).toEqual(['prioridad de hoy', 'vence hoy', 'sin fecha'])
    expect(titles(closing.movedToTomorrow)).toEqual(['prioridad de hoy', 'vence hoy'])
    expect(closing.focusMinutes).toBe(42)
    expect(closing.passes).toEqual([pass('2026-12-28')])
  })
})
