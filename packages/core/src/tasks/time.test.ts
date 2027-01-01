import { describe, expect, it } from 'vitest'
import type { FocusDay, FocusPass } from '../focus/focus.js'
import { blocksFor, DEFAULT_SCHEDULE, type CalendarEvent } from '../focus/schedule.js'
import { countsFrom, taskMillis, trackTask, type TaskLog } from './time.js'

const DAY = '2026-12-28'
const at = (time: string, day = DAY) => new Date(`${day}T${time}-06:00`)
const iso = (time: string, day = DAY) => at(time, day).toISOString()
const NONE: FocusDay = { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false }

const dayOf = (state: Partial<FocusDay> = {}, events: CalendarEvent[] = []) => (day: string) => {
  const full = { ...NONE, ...state }
  return { state: full, blocks: blocksFor(day, DEFAULT_SCHEDULE, events, full) }
}
const pass = (from: string, until: string, target: string | null) =>
  ({ createdAt: iso(from), fields: { target, reason: '', until: iso(until) } }) as FocusPass
const track = (since: string, now: string, state: Partial<FocusDay> = {}, passes: FocusPass[] = []) =>
  trackTask({ since: at(since), now: at(now), day: dayOf(state), passes })
const span = (start: string, end: string) => ({ start: iso(start), end: iso(end) })
const whole = (since: string, now: string) => [span(since, now)]

describe('trackTask', () => {
  it('cuenta en enfoque, plan, libre, cierre y fuera del horario', () => {
    for (const [since, now] of [
      ['07:00:00', '07:00:30'], ['06:10:00', '06:11:00'], ['19:00:00', '19:01:00'],
      ['19:50:00', '19:51:00'], ['22:00:00', '22:01:00'],
    ] as const) {
      expect(track(since, now)).toEqual(whole(since, now))
    }
  })

  it('no cuenta pausas ni descansos del pomodoro y corta en su límite exacto', () => {
    expect(track('08:30:00', '08:31:00')).toEqual([])
    expect(track('07:25:00', '07:26:00')).toEqual([])
    expect(track('07:19:45', '07:20:15')).toEqual([span('07:19:45', '07:20:00')])
  })

  it('no cuenta reuniones, ni en día libre', () => {
    const fields = {
      title: 'Cliente', startsAt: iso('07:00:00'), endsAt: iso('07:10:00'), allDay: false, status: 'confirmado',
    }
    const events = [{ fields } as unknown as CalendarEvent]
    for (const state of [{}, { dayOff: true }]) {
      const spans = trackTask({ since: at('06:59:30'), now: at('07:00:30'), day: dayOf(state, events), passes: [] })
      expect(spans).toEqual([span('06:59:30', '07:00:00')])
    }
    expect(track('08:30:00', '08:31:00', { dayOff: true })).toEqual(whole('08:30:00', '08:31:00'))
  })

  it('descuenta la pausa del enfoque y el permiso sin destino, no el de un sitio', () => {
    expect(track('07:00:00', '07:00:30', { pausedUntil: iso('07:15:10') })).toEqual([span('07:00:00', '07:00:10')])
    expect(track('07:00:00', '07:01:00', {}, [pass('07:00:20', '07:00:40', null)])).toEqual([
      span('07:00:00', '07:00:20'),
      span('07:00:40', '07:01:00'),
    ])
    expect(track('07:00:00', '07:01:00', {}, [pass('07:00:20', '07:00:40', 'youtube')])).toEqual(
      whole('07:00:00', '07:01:00'),
    )
  })

  it('un hueco de más de 2 minutos no cuenta', () => {
    expect(track('07:00:00', '07:02:00')).toHaveLength(1)
    expect(track('07:00:00', '07:02:01')).toEqual([])
  })

  it('cruza la medianoche con el horario de cada día', () => {
    const spans = trackTask({ since: at('23:59:30'), now: at('00:00:30', '2026-12-29'), day: dayOf(), passes: [] })
    expect(spans).toEqual([{ start: iso('23:59:30'), end: iso('00:00:30', '2026-12-29') }])
  })

  it('dice desde cuándo contará si ahora es descanso', () => {
    expect(countsFrom(at('07:00:00'), dayOf(), [])).toBeNull()
    expect(countsFrom(at('08:30:00'), dayOf(), [])).toBe(iso('09:00:00'))
    // Dos tramos seguidos sin contar: el descanso y el pomodoro siguiente no.
    expect(countsFrom(at('07:05:00'), dayOf(), [pass('07:00:00', '07:25:00', null)])).toBe(iso('07:30:00'))
  })

  it('suma todos los registros de la tarea, de todos los equipos, y por día', () => {
    const log = (task: string, start: string, end: string, day = DAY) =>
      ({ fields: { task, device: 'pc', start: iso(start, day), end: iso(end, day) } }) as TaskLog
    const logs = [
      log('a', '07:00:00', '07:10:00'),
      log('a', '07:05:00', '07:15:00'),
      log('b', '07:00:00', '08:00:00'),
      log('a', '07:00:00', '07:01:00', '2026-12-27'),
    ]
    expect(taskMillis(logs, 'a')).toBe(21 * 60_000)
    expect(taskMillis(logs, 'a', DAY)).toBe(20 * 60_000)
  })
})
