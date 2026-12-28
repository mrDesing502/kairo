import { describe, expect, it } from 'vitest'
import type { FocusDay, FocusPass } from './focus.js'
import { trackFocus } from './log.js'
import { blocksFor, DEFAULT_SCHEDULE } from './schedule.js'

const DAY = '2026-12-28'
const at = (time: string) => new Date(`${DAY}T${time}-06:00`)
const iso = (time: string) => at(time).toISOString()
const NONE: FocusDay = { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false }

function track(since: string, now: string, state: Partial<FocusDay> = {}, passes: FocusPass[] = [], targets = ['youtube']) {
  const full = { ...NONE, ...state }
  const blocks = blocksFor(DAY, DEFAULT_SCHEDULE, [], full)
  return trackFocus({ since: at(since), now: at(now), blocks, state: full, passes, targets })
}
const span = (start: string, end: string, block = 'enfoque-1/1') => ({ block, start: iso(start), end: iso(end) })
const pass = (from: string, until: string, target: string | null = 'youtube') =>
  ({ createdAt: iso(from), fields: { target, reason: '', until: iso(until) } }) as FocusPass

describe('trackFocus', () => {
  it('cuenta el tramo dentro de un bloque de enfoque', () => {
    expect(track('07:00:00', '07:00:30')).toEqual([span('07:00:00', '07:00:30')])
  })

  it('corta en el límite exacto del bloque', () => {
    expect(track('07:19:45', '07:20:15')).toEqual([span('07:19:45', '07:20:00')])
    expect(track('06:29:45', '06:30:15')).toEqual([span('06:30:00', '06:30:15')])
  })

  it('no cuenta el plan, los descansos ni el opcional sin aceptar', () => {
    expect(track('06:10:00', '06:11:00')).toEqual([])
    expect(track('07:25:00', '07:26:00')).toEqual([])
    expect(track('08:30:00', '08:31:00')).toEqual([])
    expect(track('17:10:00', '17:11:00')).toEqual([])
    expect(track('17:10:00', '17:11:00', { optionalAccepted: true })).toEqual([span('17:10:00', '17:11:00', 'enfoque-5/1')])
  })

  it('cualquier permiso descuenta, cortando en su inicio y su fin exactos', () => {
    expect(track('07:00:00', '07:01:00', {}, [pass('07:00:20', '07:00:40')])).toEqual([
      span('07:00:00', '07:00:20'),
      span('07:00:40', '07:01:00'),
    ])
  })

  it('descuenta la pausa de 15 minutos con sus límites exactos', () => {
    const paused = { pausedUntil: iso('07:15:10') }
    expect(track('07:00:00', '07:00:30', paused)).toEqual([span('07:00:00', '07:00:10')])
    expect(track('07:15:00', '07:15:30', paused)).toEqual([span('07:15:10', '07:15:30')])
  })

  it('«terminar» descuenta desde ese momento el resto del bloque, y día libre todo', () => {
    expect(track('07:00:00', '07:00:30', { endedAt: iso('07:00:10') })).toEqual([span('07:00:00', '07:00:10')])
    expect(track('07:30:00', '07:30:30', { endedAt: iso('07:00:10') })).toEqual([])
    expect(track('09:00:00', '09:00:30', { endedAt: iso('07:00:10') })).toHaveLength(1)
    expect(track('07:00:00', '07:00:30', { dayOff: true })).toEqual([])
  })

  it('un hueco de más de 2 minutos no cuenta', () => {
    expect(track('07:00:00', '07:02:00')).toEqual([span('07:00:00', '07:02:00')])
    expect(track('07:00:00', '07:02:01')).toEqual([])
    expect(track('07:05:00', '07:00:00')).toEqual([])
  })

  it('sin nada que bloquear en el equipo no hay enfoque', () => {
    expect(track('07:00:00', '07:00:30', {}, [], [])).toEqual([])
  })
})
