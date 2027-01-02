import { createClock, createMemoryOutbox, createMemoryStore } from '@kairo/core'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'
import { createWeatherCommands } from './weather.js'

function memoryLocal() {
  const values = new Map<string, string>()
  return {
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => void values.set(key, value),
  }
}

const place = (name: string, admin1?: string, country?: string) => ({ name, admin1, country, latitude: 14.5611, longitude: -90.7344 })
const FORECAST = {
  current: { temperature_2m: 18, weather_code: 0 },
  daily: { weather_code: [0], temperature_2m_max: [24], temperature_2m_min: [12], precipitation_probability_max: [10] },
}

const network = (results?: ReturnType<typeof place>[]) =>
  vi.fn<typeof fetch>(async (input) => new Response(JSON.stringify(String(input).includes('geocoding') ? { results } : FORECAST)))

const offline = () => vi.fn<typeof fetch>(async () => Promise.reject(new TypeError('fetch failed')))

function setup(fetcher: typeof fetch | null = network([place('Antigua Guatemala', 'Sacatepéquez', 'Guatemala')])) {
  const local = memoryLocal()
  return { local, ...createWeatherCommands({ local, fetch: fetcher }) }
}

describe('/clima', () => {
  it('sin ciudad dice cómo configurarla, sin usar la red', async () => {
    const fetcher = network()
    expect(await setup(fetcher).run('')).toContain('/clima ciudad <nombre>')
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('con una coincidencia la guarda y muestra el clima de ahora', async () => {
    const { run } = setup()
    expect(await run('ciudad Antigua Guatemala')).toBe('Listo: usaré el clima de Antigua Guatemala, Sacatepéquez, Guatemala.')
    expect(await run('')).toContain('Clima en Antigua Guatemala: 18 °C ahora')
  })

  it('con varias las lista y «elegir» guarda una', async () => {
    const { run, local } = setup(network([place('Antigua', 'Sacatepéquez', 'Guatemala'), place('Antigua', undefined, 'España'), place('Antigua')]))
    const list = await run('ciudad antigua')
    expect(list).toContain('  1. Antigua, Sacatepéquez, Guatemala\n  2. Antigua, España\n  3. Antigua\n')
    expect(list).toContain('/clima elegir <n>')
    expect(await local.get('weather.city')).toBeNull()
    expect(await run('elegir 9')).toBe('Escribe un número del 1 al 3.')
    expect(await run('elegir dos')).toBe('Escribe un número del 1 al 3.')
    expect(await run('elegir 2')).toBe('Listo: usaré el clima de Antigua, España.')
    expect(JSON.parse((await local.get('weather.city')) ?? '')).toMatchObject({ country: 'España', latitude: 14.56, longitude: -90.73 })
  })

  it('«elegir» sin lista pide buscar primero', async () => {
    expect(await setup().run('elegir 1')).toContain('/clima ciudad <nombre>')
  })

  it('sin coincidencias no guarda nada', async () => {
    const { run, local } = setup(network())
    expect(await run('ciudad zzz')).toBe('No encontré «zzz».')
    expect(await local.get('weather.city')).toBeNull()
  })

  it('«quitar» la olvida', async () => {
    const { run } = setup()
    await run('ciudad Antigua')
    expect(await run('quitar')).toContain('ya no consulto el clima')
    expect(await run('')).toContain('/clima ciudad')
  })

  it.each(['ciudad', 'otra cosa', 'quitar ya'])('«%s» muestra el uso', async (argument) => {
    expect(await setup().run(argument)).toContain('Usa /clima')
  })

  it('sin conexión avisa', async () => {
    const { run, local } = setup(offline())
    expect(await run('ciudad Antigua')).toBe('No pude buscar la ciudad: revisa la conexión.')
    await local.set('weather.city', JSON.stringify(place('Antigua')).replace('}', ',"region":"","country":""}'))
    expect(await run('')).toBe('No pude consultar el clima.')
  })

  it('sin red (--ahora) no consulta', async () => {
    const { run, local } = setup(null)
    expect(await run('ciudad Antigua')).toBe('Con --ahora no consulto la red.')
    await local.set('weather.city', JSON.stringify({ name: 'A', region: '', country: '', latitude: 1, longitude: 1 }))
    expect(await run('')).toBe('Con --ahora no consulto la red.')
  })
})

describe('CLI · /clima y /iniciar-dia', () => {
  function cli(fetcher: typeof fetch) {
    const app = createApp({
      store: createMemoryStore(),
      local: memoryLocal(),
      clock: createClock('pc', () => 1),
      cloud: null,
      queue: null,
      outbox: createMemoryOutbox(),
      sha256: (text) => text,
      device: 'pc',
      now: () => new Date('2026-12-28T13:00:00.000Z'),
      newId: () => 'id',
      morning: { fetch: fetcher, run: null },
    })
    return async (line: string) => (await app.handle(line)).text
  }

  it('la ayuda lo incluye y el saludo trae el clima de la ciudad elegida', async () => {
    const say = cli(network([place('Antigua Guatemala')]))
    expect(await say('/ayuda')).toContain('/clima [ciudad <nombre> | elegir <n> | quitar]')
    await say('/clima ciudad Antigua Guatemala')
    expect(await say('/iniciar-dia')).toContain('Clima en Antigua Guatemala')
  })
})
