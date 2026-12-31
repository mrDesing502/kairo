import { describe, expect, it } from 'vitest'
import { mergeRecord } from '../record/merge.js'
import type { AnyRec } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import { createMemoryStore } from '../sync/memory-store.js'
import type { Remote } from '../sync/remote.js'
import { createSync } from '../sync/sync.js'
import {
  createFocusLog,
  createFocusPass,
  editFocusDay,
  focusAt,
  focusDayId,
  focusMinutes,
  readFocusDay,
  type FocusDay,
  type FocusPass,
} from './focus.js'
import { blocksFor, DEFAULT_SCHEDULE } from './schedule.js'

const MONDAY = '2026-12-28'
const CREATED = '2026-12-27T16:00:00.000Z'
const FREE: FocusDay = { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false }

const at = (time: string, day = MONDAY) => new Date(`${day}T${time}:00.000-06:00`)
const iso = (time: string, day = MONDAY) => at(time, day).toISOString()

const clock = createClock('pc', () => 1000)
let ids = 0
const pass = (target: string | null, until: string): FocusPass =>
  createFocusPass({ target, reason: '', until: iso(until) }, { id: `p${(ids += 1)}`, createdAt: CREATED, clock })

const now = (time: string, state: Partial<FocusDay> = {}, passes: FocusPass[] = [], device: 'pc' | 'mac' = 'pc') => {
  const full = { ...FREE, ...state }
  return focusAt(at(time), blocksFor(MONDAY, DEFAULT_SCHEDULE, [], full), full, passes, device)
}

describe('focusAt', () => {
  it('el descanso de 10 minutos sigue bloqueado', () => {
    expect(now('07:25')).toMatchObject({ blocked: true, block: { kind: 'pausa' } })
  })

  it('entrar a las 10:00 cae en el bloque vigente', () => {
    expect(now('10:00')).toMatchObject({ blocked: true, block: { id: 'enfoque-2/3' }, until: iso('10:50') })
  })

  it('un bloque es [inicio, fin)', () => {
    expect(now('08:20')).toMatchObject({ blocked: false, targets: [], until: iso('09:00'), block: { id: 'desayuno' } })
    expect(now('05:00')).toMatchObject({ blocked: false, block: null, until: iso('06:00') })
    expect(now('20:00')).toEqual({ blocked: false, targets: [], until: null, block: null })
  })

  it('el bloque 5 solo bloquea si se aceptó', () => {
    expect(now('17:30')).toMatchObject({ blocked: false, targets: [] })
    expect(now('17:30', { optionalAccepted: true }).blocked).toBe(true)
  })

  it('usa los destinos del equipo', () => {
    expect(now('07:00').targets).toEqual(DEFAULT_SCHEDULE.blockedTargets.pc)
    expect(now('07:00', {}, [], 'mac').targets).toEqual(DEFAULT_SCHEDULE.blockedTargets.mac)
  })

  it('un permiso para YouTube libera solo YouTube y vence a los 15 minutos', () => {
    const passes = [pass('youtube', '07:15')]
    const during = now('07:00', {}, passes)
    expect(during.blocked).toBe(true)
    expect(during.targets).not.toContain('youtube')
    expect(during.targets).toContain('instagram')
    expect(during.until).toBe(iso('07:15'))
    expect(now('07:15', {}, passes).targets).toContain('youtube')
  })

  it('los alias liberan sus destinos', () => {
    expect(now('07:00', {}, [pass('redes', '07:15')]).targets).toEqual(['youtube', 'discord', 'telegram', 'steam', 'juegos'])
    expect(now('07:00', {}, [pass('redes sociales', '07:15')]).targets).not.toContain('reddit')
    const games = now('07:00', {}, [pass('juegos', '07:15')]).targets
    expect(games).not.toContain('juegos')
    expect(games).not.toContain('steam')
  })

  it('sin destino libera todo, y si no queda nada no está bloqueado', () => {
    expect(now('07:00', {}, [pass(null, '07:05')])).toMatchObject({ blocked: false, targets: [], until: iso('07:05') })
    const all = DEFAULT_SCHEDULE.blockedTargets.mac.map((target) => pass(target, '07:05'))
    expect(now('07:00', {}, all, 'mac')).toMatchObject({ blocked: false, targets: [] })
  })

  it('la pausa libera mientras no llegue su hora', () => {
    const state = { pausedUntil: iso('07:10') }
    expect(now('07:00', state)).toMatchObject({ blocked: false, until: iso('07:10') })
    expect(now('07:10', state).blocked).toBe(true)
  })

  it('terminar libera hasta el fin del grupo, con sus pomodoros y pausas', () => {
    const state = { endedAt: iso('06:40') }
    expect(now('07:25', state).blocked).toBe(false)
    expect(now('08:00', state)).toMatchObject({ blocked: false, until: iso('09:00') })
    expect(now('09:00', state).blocked).toBe(true)
  })

  it('until salta los límites donde nada cambia', () => {
    expect(now('06:10').until).toBe(iso('08:20'))
  })

  it('en día libre no bloquea', () => {
    expect(now('07:00', { dayOff: true })).toMatchObject({ blocked: false, until: null })
  })
})

describe('FocusDay', () => {
  const stamp = (name: string) => ({ clock: createClock(name, () => 2000), createdAt: CREATED })

  it('completa lo que falta o no vale con los valores por defecto', () => {
    expect(readFocusDay(undefined)).toEqual(FREE)
    const bad = { kind: 'focus_day' as const, id: focusDayId(MONDAY), createdAt: CREATED, stamps: {} }
    expect(readFocusDay({ ...bad, fields: { pausedUntil: 'mañana', dayOff: true } })).toEqual({ ...FREE, dayOff: true })
  })

  it('al crear sella solo lo que cambia y sin cambios no crea nada', () => {
    expect(editFocusDay(undefined, MONDAY, { pausedUntil: null, dayOff: false }, stamp('pc'))).toBeNull()
    const record = editFocusDay(undefined, MONDAY, { pausedUntil: iso('07:00'), endedAt: null }, stamp('pc'))
    expect(record).toMatchObject({ kind: 'focus_day', id: `focus:${MONDAY}` })
    expect(Object.keys(record?.fields ?? {})).toEqual(['pausedUntil'])
    expect(Object.keys(record?.stamps ?? {})).toEqual(['pausedUntil'])
    expect(editFocusDay(record ?? undefined, MONDAY, { endedAt: null }, stamp('pc'))).toBeNull()
  })

  it('dos equipos sin conexión: uno pausa y otro acepta el opcional, y sobreviven los dos', () => {
    const paused = editFocusDay(undefined, MONDAY, { pausedUntil: iso('07:00') }, stamp('pc')) as AnyRec
    const accepted = editFocusDay(undefined, MONDAY, { optionalAccepted: true }, stamp('mac')) as AnyRec
    for (const merged of [mergeRecord(paused, accepted), mergeRecord(accepted, paused)]) {
      expect(readFocusDay(merged)).toEqual({ ...FREE, pausedUntil: iso('07:00'), optionalAccepted: true })
    }
  })

  it('pausar en un equipo afecta al otro tras sincronizar', async () => {
    const rows = new Map<string, { record: AnyRec; seq: number }>()
    let seq = 0
    const remote: Remote = {
      now: async () => 0,
      async push(records) {
        for (const incoming of records) {
          const key = `${incoming.kind}/${incoming.id}`
          const stored = rows.get(key)?.record
          rows.set(key, { record: stored ? mergeRecord(stored, incoming) : incoming, seq: ++seq })
        }
      },
      async pull(after) {
        const page = [...rows.values()].filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq)
        return { records: page.map((row) => row.record), cursor: page.at(-1)?.seq ?? after }
      },
    }
    const device = (name: string) => {
      const store = createMemoryStore()
      const own = createClock(name, () => at('07:00').getTime())
      return { store, clock: own, sync: createSync(store, remote, own) }
    }
    const pc = device('pc')
    const mac = device('mac')
    const record = editFocusDay(undefined, MONDAY, { pausedUntil: iso('07:15') }, { clock: pc.clock, createdAt: CREATED })
    await pc.store.saveLocal(record as AnyRec)
    await pc.sync.syncNow()
    await mac.sync.syncNow()

    const state = readFocusDay((await mac.store.list('focus_day'))[0])
    const blocks = blocksFor(MONDAY, DEFAULT_SCHEDULE, [], state)
    expect(focusAt(at('07:05'), blocks, state, [], 'mac').blocked).toBe(false)
    expect(focusAt(at('07:15'), blocks, state, [], 'mac').blocked).toBe(true)
  })
})

describe('focusMinutes', () => {
  const log = (start: string, end: string | null, device: 'pc' | 'mac' = 'pc') =>
    createFocusLog(
      { device, block: 'enfoque-1', start, end },
      { id: `l${(ids += 1)}`, createdAt: CREATED, clock },
    )

  it('une los intervalos de todos los equipos', () => {
    const logs = [
      log(iso('07:00'), iso('08:00')),
      log(iso('07:30'), iso('08:30'), 'mac'),
      log(iso('07:40'), iso('07:50')),
      log(iso('10:00'), iso('10:10')),
    ]
    expect(focusMinutes(logs, MONDAY)).toBe(100)
  })

  it('recorta al día de Guatemala e ignora los que no tienen fin o lo tienen antes del inicio', () => {
    const logs = [
      log(iso('23:30'), iso('00:45', '2026-12-29')),
      log(iso('09:00'), null),
      log(iso('11:00'), iso('10:00')),
    ]
    expect(focusMinutes(logs, MONDAY)).toBe(30)
    expect(focusMinutes(logs, '2026-12-29')).toBe(45)
    expect(focusMinutes([], MONDAY)).toBe(0)
  })
})
