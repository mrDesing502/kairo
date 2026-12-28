import {
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  createRecord,
  readFocusDay,
} from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createApp, type Cloud } from './app.js'

/** Lunes 28 de diciembre a la hora de Guatemala dada. */
const at = (time: string, day = '2026-12-28') => new Date(`${day}T${time}:00.000-06:00`)

function setup(start = '07:00', day?: string) {
  let now = at(start, day)
  let ids = 0
  const syncs: number[] = []
  const store = createMemoryStore()
  const clock = createClock('pc', () => now.getTime())
  const cloud: Cloud = {
    signIn: async () => null,
    syncNow: async () => {
      syncs.push(1)
      return 'al_dia'
    },
    state: () => 'al_dia',
  }
  const app = createApp({
    store,
    local: { get: async () => null, set: async () => {} },
    clock,
    cloud,
    queue: null,
    outbox: createMemoryOutbox(),
    sha256: (text) => text,
    device: 'pc',
    now: () => now,
    newId: () => `id-${(ids += 1)}`,
  })
  const say = async (line: string) => (await app.handle(line)).text
  const login = async () => {
    await say('/entrar')
    await say('a@example.com')
    await say('secreta')
    syncs.length = 0
  }
  const focusDay = async () => readFocusDay((await store.list('focus_day'))[0])
  const passes = async () => (await store.list('focus_pass')).map((record) => record.fields)
  const records = async () =>
    (await Promise.all((['focus_day', 'focus_pass', 'settings'] as const).map((kind) => store.list(kind)))).flat()
  const goTo = (time: string) => (now = at(time, day))
  return { app, store, clock, say, login, focusDay, passes, records, goTo, syncs }
}

describe('CLI · horario y enfoque', () => {
  it('/horario muestra los bloques de hoy y marca el actual', async () => {
    const { say } = setup()
    const text = await say('/horario')
    expect(text).toContain('> 06:30–07:20 Enfoque 1 · bloquea')
    expect(text).toContain('  08:20–09:00 Desayuno · libre')
    expect(text).toContain('17:00–17:50 Enfoque 5 (opcional, sin aceptar) · libre')
  })

  it('/horario incluye las reuniones guardadas', async () => {
    const { say, store, clock } = setup()
    const fields = {
      title: 'Cliente',
      startsAt: at('09:00').toISOString(),
      endsAt: at('10:00').toISOString(),
      allDay: false,
      status: 'confirmado',
    }
    await store.saveLocal(createRecord('event', 'ev1', fields, clock, at('07:00').toISOString()))
    expect(await say('/horario')).toContain('09:00–10:00 Reunión · libre')
  })

  it('/horario 25/5 cambia el pomodoro y rechaza valores absurdos', async () => {
    const { say, records } = setup()
    for (const bad of ['/horario 0/0', '/horario 500/5', '/horario 25/90', '/horario rápido']) {
      expect(await say(bad)).toContain('25/5')
    }
    expect(await records()).toEqual([])
    expect(await say('/horario 25/5')).toContain('25/5')
    expect(await say('/horario')).toContain('06:30–06:55 Enfoque 1')
    await say('/horario 50/10')
    expect(await say('/horario')).toContain('06:30–07:20 Enfoque 1')
  })

  it('/enfoque dice el estado, la hora y los destinos', async () => {
    const { say, goTo } = setup()
    const blocked = await say('/enfoque')
    expect(blocked).toContain('Bloqueado hasta las 08:20')
    expect(blocked).toContain('youtube')
    goTo('08:30')
    expect(await say('/enfoque')).toContain('Sin bloqueo hasta las 09:00')
    goTo('21:00')
    expect(await say('/enfoque')).toContain('Sin bloqueo el resto del día')
  })

  it('/enfoque aceptar acepta el opcional de hoy', async () => {
    const { say, focusDay } = setup('17:10')
    expect(await say('/enfoque aceptar')).toContain('Aceptado')
    expect((await focusDay()).optionalAccepted).toBe(true)
    expect(await say('/enfoque')).toContain('Bloqueado')
    expect(await say('/enfoque aceptar')).toContain('Ya')
  })

  it('el sábado no hay opcional que aceptar', async () => {
    const { say, records } = setup('08:00', '2027-01-02')
    expect(await say('/enfoque aceptar')).toContain('no hay bloque opcional')
    expect(await records()).toEqual([])
  })

  it('pausar libera 15 minutos y sincroniza', async () => {
    const { app, say, login, focusDay, syncs } = setup()
    await login()
    expect(await say('pausa el enfoque')).toContain('07:15')
    await app.close()
    expect(syncs.length).toBeGreaterThan(0)
    expect((await focusDay()).pausedUntil).toBe(at('07:15').toISOString())
    expect(await say('/enfoque')).toContain('Sin bloqueo hasta las 07:15')
  })

  it('terminar libera el bloque actual y reanudar lo recupera', async () => {
    const { say, focusDay, goTo } = setup()
    expect(await say('termina el enfoque')).toContain('Sin bloqueo hasta las 09:00')
    goTo('07:45')
    expect(await say('/enfoque')).toContain('Sin bloqueo')
    expect(await say('reanuda el enfoque')).toContain('Bloqueado')
    expect(await focusDay()).toMatchObject({ endedAt: null, pausedUntil: null, dayOff: false })
  })

  it.each(['pausa el enfoque', 'dame 5 minutos'])('tras «%s» también se puede terminar', async (first) => {
    const { say, goTo } = setup()
    await say(first)
    expect(await say('termina el enfoque')).toContain('Sin bloqueo hasta las 09:00')
    goTo('07:45')
    expect(await say('/enfoque')).toContain('Sin bloqueo hasta las 09:00')
  })

  it('una pausa y un permiso vigentes se pueden alargar', async () => {
    const { say, goTo } = setup()
    await say('dame youtube')
    goTo('07:10')
    expect(await say('dame youtube')).toContain('07:25')
    await say('pausa el enfoque')
    goTo('07:20')
    expect(await say('pausa el enfoque')).toContain('07:35')
    expect(await say('/enfoque')).toContain('Sin bloqueo hasta las 07:35')
  })

  it('sin nada bloqueado, pausar y terminar no guardan nada', async () => {
    const { say, records } = setup('08:30')
    expect(await say('pausa el enfoque')).toContain('no hay nada bloqueado')
    expect(await say('termina el enfoque')).toContain('no hay nada bloqueado')
    expect(await say('reanuda el enfoque')).toContain('Sin bloqueo')
    expect(await records()).toEqual([])
  })

  it('día libre quita los bloqueos y reanudar los devuelve', async () => {
    const { say, focusDay } = setup()
    expect(await say('día libre')).toContain('libre')
    expect((await focusDay()).dayOff).toBe(true)
    expect(await say('/enfoque')).toContain('día libre')
    await say('reanudar el enfoque')
    expect(await say('/enfoque')).toContain('Bloqueado')
  })

  it('un permiso crea un pase con destino, motivo y fin', async () => {
    const { say, passes } = setup()
    expect(await say('necesito YouTube para GeoReport')).toContain('07:15')
    expect(await passes()).toEqual([{ target: 'youtube', reason: 'GeoReport', until: at('07:15').toISOString() }])
    const status = await say('/enfoque')
    expect(status).not.toContain('youtube')
    expect(status).toContain('instagram')
  })

  it('«dame 5 minutos» libera todo', async () => {
    const { say } = setup()
    expect(await say('dame 5 minutos')).toContain('07:05')
    expect(await say('/enfoque')).toContain('Sin bloqueo hasta las 07:05')
  })

  it('un permiso para algo que no está bloqueado no guarda nada', async () => {
    const { say, records, goTo } = setup()
    expect(await say('dame netflix')).toContain('no está bloqueado')
    goTo('08:30')
    expect(await say('dame youtube')).toContain('no está bloqueado')
    expect(await say('dame 5 minutos')).toContain('no hay nada bloqueado')
    expect(await records()).toEqual([])
  })

  it('la ayuda incluye el horario', async () => {
    const help = await setup().say('/ayuda')
    for (const text of ['/horario', '/enfoque', 'dame 5 minutos']) expect(help).toContain(text)
  })
})
