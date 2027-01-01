import { describe, expect, it } from 'vitest'
import type { FocusDay } from '../focus/focus.js'
import { blocksFor, DEFAULT_SCHEDULE, type CalendarEvent } from '../focus/schedule.js'
import { createClock } from '../record/stamp.js'
import { createTask, type Task, type TaskFields } from '../tasks/task.js'
import type { TaskLog } from '../tasks/time.js'
import { wallClock } from '../tasks/dates.js'
import { planDay, type DayPlan } from './plan.js'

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
const log = (id: string, start: string, end: string) =>
  ({ fields: { task: id, device: 'mac', start: at(start).toISOString(), end: at(end).toISOString() } }) as TaskLog
const meeting = (start: string, end: string) =>
  ({
    fields: { title: 'Cliente', startsAt: at(start).toISOString(), endsAt: at(end).toISOString(), allDay: false, status: 'confirmado' },
  }) as CalendarEvent

type Options = { now?: string; state?: Partial<FocusDay>; events?: CalendarEvent[]; logs?: TaskLog[] }
function plan(tasks: Task[], { now = '06:00', state = {}, events = [], logs = [] }: Options = {}): DayPlan {
  const full = { ...NONE, ...state }
  const blocks = blocksFor(DAY, DEFAULT_SCHEDULE, events, full)
  return planDay({ now: at(now), tasks, device: 'pc', blocks, state: full, logs })
}
const time = (instant: string) => wallClock(new Date(instant)).time
const shown = ({ pieces }: DayPlan) => pieces.map((each) => `${time(each.start)}-${time(each.end)} ${each.task.id} ${each.part}/${each.parts}`)
const missing = ({ leftover }: DayPlan) => leftover.map((each) => `${each.task.id} ${each.minutes}`)

describe('planDay', () => {
  it('parte una tarea larga en pomodoros y la siguiente aprovecha lo que sobra', () => {
    const result = plan([task('a', 120), task('b', 30)])
    expect(shown(result)).toEqual(['06:30-07:20 a 1/3', '07:30-08:20 a 2/3', '09:00-09:20 a 3/3', '09:20-09:50 b 1/1'])
    expect(result).toMatchObject({ available: 400, free: 250, leftover: [] })
  })

  it('sigue el orden de Kairo: vencida, de hoy, prioridad del día y el resto', () => {
    const tasks = [
      task('resto', 10, { priority: 1 }),
      task('top', 10, { topOn: DAY }),
      task('hoy', 10, { dueOn: DAY }),
      task('vencida', 10, { dueOn: '2026-12-20' }),
    ]
    expect(plan(tasks).pieces.map((each) => each.task.id)).toEqual(['vencida', 'hoy', 'top', 'resto'])
  })

  it('sin duración reserva 50 minutos y lo marca', () => {
    const result = plan([task('a', null)])
    expect(shown(result)).toEqual(['06:30-07:20 a 1/1'])
    expect(result.pieces[0]?.basis).toBe('sin_estimar')
  })

  it('dice cuánto falta de lo que no cabe, entero o en parte', () => {
    const result = plan([task('a', 390), task('b', 40), task('c', null)])
    expect(missing(result)).toEqual(['b 30', 'c 50'])
    expect(result.leftover.map((each) => each.started)).toEqual([true, false])
    expect(result).toMatchObject({ free: 0, optional: 100 })
  })

  it('descuenta lo medido en todos los equipos y avisa si ya gastó lo estimado', () => {
    const logs = [log('a', '05:00', '05:40'), log('b', '05:00', '05:30')]
    const result = plan([task('a', 60), task('b', 30)], { logs })
    expect(shown(result)).toEqual(['06:30-06:50 a 1/1', '06:50-07:20 b 1/2', '07:30-07:50 b 2/2'])
    expect(result.pieces.map((each) => each.basis)).toEqual(['estimada', 'excedida', 'excedida'])
  })

  it('empieza ahora, al minuto siguiente, y no antes de que acabe la pausa', () => {
    const late = planDay({
      now: new Date(at('09:10').getTime() + 20_000), tasks: [task('a', 10)], device: 'pc',
      blocks: blocksFor(DAY, DEFAULT_SCHEDULE, [], NONE), state: NONE, logs: [],
    })
    expect(shown(late)).toEqual(['09:11-09:21 a 1/1'])
    const paused = plan([task('a', 10)], { now: '09:10', state: { pausedUntil: at('09:25').toISOString() } })
    expect(shown(paused)).toEqual(['09:25-09:35 a 1/1'])
  })

  it('no usa reuniones, el bloque terminado ni un día libre', () => {
    expect(shown(plan([task('a', 50)], { events: [meeting('06:00', '09:00')] }))).toEqual(['09:00-09:50 a 1/1'])
    const ended = plan([task('a', 50)], { now: '06:40', state: { endedAt: at('06:40').toISOString() } })
    expect(shown(ended)).toEqual(['09:00-09:50 a 1/1'])
    expect(plan([task('a', 50)], { state: { dayOff: true } })).toMatchObject({ pieces: [], available: 0 })
  })

  it('el bloque opcional solo cuenta si se aceptó', () => {
    const options = { now: '16:30' }
    expect(plan([task('a', 50)], options)).toMatchObject({ pieces: [], available: 0, optional: 100 })
    const accepted = plan([task('a', 50)], { ...options, state: { optionalAccepted: true } })
    expect(shown(accepted)).toEqual(['17:00-17:50 a 1/1'])
  })

  it('no empieza una tarea en menos de 10 minutos, pero sí la termina en ellos', () => {
    expect(shown(plan([task('a', 45), task('b', 20)]))).toEqual(['06:30-07:15 a 1/1', '07:30-07:50 b 1/1'])
    expect(shown(plan([task('a', 45), task('b', 5)]))).toEqual(['06:30-07:15 a 1/1', '07:15-07:20 b 1/1'])
  })

  it('avisa si termina después de su hora', () => {
    const tasks = [task('a', 50, { dueOn: DAY, dueTime: '07:00' }), task('b', 20, { dueOn: DAY, dueTime: '15:00' })]
    expect(plan(tasks).pieces.map((each) => each.late)).toEqual([true, false])
  })

  it('deja fuera lo hecho, lo de otro equipo y la próxima vez de una que se repite', () => {
    const repeat = { every: 'dia' } as const
    const tasks = [
      task('mac', 10, { assignee: 'mac' }),
      task('mañana', 10, { dueOn: '2026-12-29', repeat }),
      task('hoy', 10, { dueOn: DAY, repeat }),
      task('archivada', 10, { status: 'archivada' }),
    ]
    const result = plan(tasks)
    expect(result.pieces.map((each) => each.task.id)).toEqual(['hoy'])
    expect(result.leftover).toEqual([])
  })
})
