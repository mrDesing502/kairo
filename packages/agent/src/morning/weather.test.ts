import { describe, expect, it, vi } from 'vitest'
import type { LocalState } from '../store/sqlite-store.js'
import { saveCity, savedCity, searchCity, weatherLine, type City } from './weather.js'

function memoryLocal(): LocalState {
  const values = new Map<string, string>()
  return { get: async (key) => values.get(key) ?? null, set: async (key, value) => void values.set(key, value) }
}

const ANTIGUA: City = { name: 'Antigua Guatemala', region: 'Sacatepéquez', country: 'Guatemala', latitude: 14.56, longitude: -90.73 }

const replying = (body: unknown, status = 200) =>
  vi.fn<typeof fetch>(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }))

const forecast = (code: number | null = 2, extra: Record<string, unknown> = {}) => ({
  current: { temperature_2m: 18.4, weather_code: code },
  daily: {
    weather_code: [code],
    temperature_2m_max: [24.6],
    temperature_2m_min: [12.2],
    precipitation_probability_max: [40],
    ...extra,
  },
})

describe('buscar ciudad', () => {
  it('pide por GET, sin redirecciones ni cabeceras, y valida la respuesta', async () => {
    const fetcher = replying({ results: [{ name: 'Antigua Guatemala', latitude: 14.5611, longitude: -90.7344 }] })
    expect(await searchCity(fetcher, 'Antigua & Barbuda')).toEqual([
      { name: 'Antigua Guatemala', region: '', country: '', latitude: 14.5611, longitude: -90.7344 },
    ])
    const [url, init] = fetcher.mock.calls[0] ?? []
    expect(String(url)).toBe(
      'https://geocoding-api.open-meteo.com/v1/search?name=Antigua+%26+Barbuda&count=5&language=es&format=json',
    )
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' })
    expect(init?.headers).toBeUndefined()
    expect(init?.signal).toBeInstanceOf(AbortSignal)
  })

  it('sin coincidencias no falta nada', async () => {
    expect(await searchCity(replying({}), 'zzz')).toEqual([])
  })

  it.each([
    ['otro estado', replying({}, 500)],
    ['algo que no es JSON', replying('<html>')],
    ['otra forma', replying({ results: [{ name: 'x' }] })],
  ])('lanza con %s', async (_case, fetcher) => {
    await expect(searchCity(fetcher, 'x')).rejects.toThrow()
  })
})

describe('ciudad guardada', () => {
  it('se guarda con dos decimales y se puede quitar', async () => {
    const local = memoryLocal()
    await saveCity(local, { ...ANTIGUA, latitude: 14.5611, longitude: -90.7344 })
    expect(await savedCity(local)).toEqual({ ...ANTIGUA, latitude: 14.56, longitude: -90.73 })
    await saveCity(local, null)
    expect(await savedCity(local)).toBeNull()
  })

  it.each(['{', '"hola"', '{"name":"x","latitude":999,"longitude":0}'])('si está corrupta (%s) es como no tenerla', async (stored) => {
    const local = memoryLocal()
    await local.set('weather.city', stored)
    expect(await savedCity(local)).toBeNull()
  })
})

describe('pronóstico', () => {
  it('arma la línea con crédito', async () => {
    const fetcher = replying(forecast())
    expect(await weatherLine(fetcher, ANTIGUA)).toBe(
      'Clima en Antigua Guatemala: 18 °C ahora, mínima 12 °C, máxima 25 °C, parcialmente nublado, probabilidad de lluvia 40 % (Open-Meteo.com).',
    )
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      'https://api.open-meteo.com/v1/forecast?latitude=14.56&longitude=-90.73&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=America%2FGuatemala&forecast_days=1',
    )
  })

  it('omite un código desconocido y lo que venga vacío', async () => {
    const line = await weatherLine(replying(forecast(1234, { precipitation_probability_max: [null] })), ANTIGUA)
    expect(line).toBe('Clima en Antigua Guatemala: 18 °C ahora, mínima 12 °C, máxima 25 °C (Open-Meteo.com).')
  })

  it('lanza si no trae ningún dato', async () => {
    const empty = {
      current: { temperature_2m: null, weather_code: null },
      daily: { weather_code: [null], temperature_2m_max: [null], temperature_2m_min: [null], precipitation_probability_max: [null] },
    }
    await expect(weatherLine(replying(empty), ANTIGUA)).rejects.toThrow()
  })
})
