import { describe, expect, it } from 'vitest'
import type { FocusDay } from '../focus/focus.js'
import { blocksFor, DEFAULT_SCHEDULE, type CalendarEvent } from '../focus/schedule.js'
import { createClock } from '../record/stamp.js'
import { wallClock } from '../tasks/dates.js'
import { createTask, type Task, type TaskFields } from '../tasks/task.js'
import { planDay, type PlanInput } from './plan.js'
import { createPlanRef, readPlanRef, replan, type PlanRef, type Replan } from './replan.js'

const DAY = '2026-12-28'
const at = (time: string) => new Date(`${DAY}T${time}:00.000-06:00`)
const NONE: FocusDay = { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false }
const clock = createClock('pc', () => 1)

let ids = 0
const task = (title: string, estimateMinutes: number | null, patch: Partial<TaskFields> = {}): Task => {
  ids += 1
  const createdAt = new Date(Date.parse('2026-12-27T00:00:00.000Z') + ids * 1000).toISOString()
  return createTask({ title, estimateMinutes, ...patch }, { id: title, createdAt, clock })
}
const meeting = (start: string, end: string) =>
  ({
    fields: { title: 'Cliente', startsAt: at(start).toISOString(), endsAt: at(end).toISOString(), allDay: false, status: 'confirmado' },
  }) as CalendarEvent

type Options = { now?: string | Date; state?: Partial<FocusDay>; events?: CalendarEvent[] }
function input(tasks: Task[], { now = '06:00', state = {}, events = [] }: Options = {}): PlanInput {
  const full = { ...NONE, ...state }
  return {
    now: typeof now === 'string' ? at(now) : now,
    tasks,
    device: 'pc',
    blocks: blocksFor(DAY, DEFAULT_SCHEDULE, events, full),
    state: full,
    logs: [],
  }
}
function reference(tasks: Task[], options: Options = {}): PlanRef {
  const data = input(tasks, options)
  return createPlanRef(data, planDay(data))
}
const changes = (found: Replan | null) =>
  found?.changes.map(({ task: each, kind, at: when }) => `${each.id} ${kind}${when ? ` ${wallClock(new Date(when)).time}` : ''}`)
const done = (each: Task): Task => ({ ...each, fields: { ...each.fields, status: 'hecha' } })

/** La referencia ya con lo avisado; falla si no había aviso. */
function warned(found: Replan | null): PlanRef {
  if (!found) throw new Error('Sin aviso')
  return found.ref
}

describe('replan · atraso', () => {
  const a = task('a', 30)
  const b = task('b', 20)
  const ref = reference([a, b])

  it('avisa a los 10 min del final previsto, no antes', () => {
    expect(replan(ref, input([a, b], { now: '07:09' }))).toBeNull()
    const found = replan(ref, input([a, b], { now: '07:10' }))
    expect(found?.late.map(({ task: each, minutes }) => [each.id, minutes])).toEqual([['a', 10]])
    expect(changes(found)).toEqual(['a pasa 07:10', 'b pasa 07:50'])
  })

  it('no avisa de la completada a tiempo ni de la que pasó a otro equipo', () => {
    expect(replan(ref, input([done(a), b], { now: '07:10' }))).toBeNull()
    const moved = { ...a, fields: { ...a.fields, assignee: 'mac' as const } }
    expect(replan(ref, input([moved, b], { now: '07:10' }))).toBeNull()
  })

  it('una vez por tarea: la siguiente que se atrasa sí avisa', () => {
    const first = replan(ref, input([a, b], { now: '07:10' }))
    expect(replan(warned(first), input([a, b], { now: '07:15' }))).toBeNull()
    const second = replan(warned(first), input([a, b], { now: '07:30' }))
    expect(second?.late.map(({ task: each }) => each.id)).toEqual(['b'])
  })

  it('no cuenta la que ya no cabía entera en la referencia', () => {
    const long = task('larga', 500)
    const partial = reference([long])
    expect(replan(partial, input([long], { now: '19:00' }))).toBeNull()
  })
})

describe('replan · menos tiempo', () => {
  const a = task('a', 120)
  const ref = reference([a])
  const filler = task('relleno', 300)
  const full = reference([filler])

  it('con 9 min menos no avisa y con 10 sí', () => {
    expect(replan(full, input([filler], { events: [meeting('09:00', '09:09')] }))).toBeNull()
    const found = replan(full, input([filler], { events: [meeting('09:00', '09:10')] }))
    expect(found?.lost).toBe(10)
  })

  it('sin cambios en el reparto no avisa aunque se pierda tiempo', () => {
    expect(replan(ref, input([a], { events: [meeting('14:30', '16:20')] }))).toBeNull()
  })

  it('el redondeo al minuto no inventa pérdidas', () => {
    const now = new Date(at('09:10').getTime() + 40_000)
    expect(replan(full, input([filler], { now }))).toBeNull()
  })

  it('solo repite si se pierden otros 10 min', () => {
    const one = replan(full, input([filler], { events: [meeting('09:00', '09:15')] }))
    expect(one?.lost).toBe(15)
    expect(replan(warned(one), input([filler], { events: [meeting('09:00', '09:24')] }))).toBeNull()
    const more = replan(warned(one), input([filler], { events: [meeting('09:00', '09:25')] }))
    expect(more?.lost).toBe(25)
  })

  it('otra pérdida, cuando la anterior ya pasó, también avisa', () => {
    const spare = task('holgada', 400)
    const whole = reference([spare])
    const one = replan(whole, input([spare], { events: [meeting('06:30', '07:20')] }))
    expect(one).not.toBeNull()
    const later = input([spare], { now: '08:30', events: [meeting('06:30', '07:20'), meeting('09:00', '09:15')] })
    expect(replan(warned(one), later)?.lost).toBe(15)
  })

  it('en día libre avisa de la pérdida, y nada más', () => {
    const urgent = task('urgente', 10, { priority: 1 })
    const found = replan(ref, input([a, urgent], { now: '09:00', state: { dayOff: true } }))
    expect(found).toMatchObject({ late: [], urgent: [] })
    expect(found?.lost).toBeGreaterThan(0)
    expect(changes(found)).toEqual(['urgente no_cabe', 'a ya_no_cabe'])
  })
})

describe('replan · urgente', () => {
  const a = task('a', 30)
  const ref = reference([a])

  it.each([
    ['sin fecha', {}],
    ['de hoy', { dueOn: DAY }],
    ['vencida', { dueOn: '2026-12-20' }],
    ['de cualquiera', { assignee: 'cualquiera' as const }],
  ])('avisa de una nueva %s y no la repite', (name, patch) => {
    const urgent = task(name, 20, { priority: 1, ...patch })
    const found = replan(ref, input([a, urgent]))
    expect(found?.urgent.map((each) => each.id)).toEqual([name])
    expect(changes(found)).toEqual([`${name} entra 06:30`, 'a pasa 06:50'])
    expect(replan(warned(found), input([a, urgent]))).toBeNull()
  })

  it('avisa de una que se cambió a urgente, no de las ya conocidas', () => {
    const b = task('b', 20)
    const known = reference([a, b])
    const changed = { ...b, fields: { ...b.fields, priority: 1 as const } }
    expect(replan(known, input([a, changed]))?.urgent.map((each) => each.id)).toEqual(['b'])
    expect(replan(reference([a, changed]), input([a, changed]))).toBeNull()
  })

  it('no avisa de una urgente futura ni de otro equipo', () => {
    const future = task('futura', 20, { priority: 1, dueOn: '2026-12-29' })
    const mac = task('mac', 20, { priority: 1, assignee: 'mac' })
    expect(replan(ref, input([a, future, mac]))).toBeNull()
  })

  it('dice lo que ya no cabe o deja de caber entero', () => {
    const b = task('b', 60)
    const c = task('c', 10)
    const tight = reference([b, c], { now: '15:00' })
    const urgent = task('u', 30, { priority: 1 })
    expect(changes(replan(tight, input([b, c, urgent], { now: '15:00' })))).toEqual([
      'u entra 15:00', 'b ya_no_cabe_entera', 'c ya_no_cabe',
    ])
  })
})

describe('readPlanRef', () => {
  const ref = reference([task('a', 30)])

  it('lee la de hoy y descarta la corrupta, la incompleta o la de otro día', () => {
    expect(readPlanRef(JSON.stringify(ref), DAY)).toEqual(ref)
    for (const raw of [null, '', '{', '[]', JSON.stringify({ day: DAY }), JSON.stringify({ ...ref, day: '2026-12-27' })]) {
      expect(readPlanRef(raw, DAY)).toBeNull()
    }
  })
})
