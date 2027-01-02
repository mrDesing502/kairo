import { z } from 'zod'
import { cleanText } from '../claude/digest.js'
import type { LocalState } from '../store/sqlite-store.js'
import { getText } from './net.js'

const CITY = 'weather.city'
const MAX_NAME = 80

const name = z.string().transform((text) => cleanText(text, MAX_NAME))
const citySchema = z.object({
  name: name.pipe(z.string().min(1)),
  region: name,
  country: name,
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})
export type City = z.infer<typeof citySchema>

const searchSchema = z.object({
  results: z
    .array(
      citySchema
        .pick({ name: true, latitude: true, longitude: true })
        .extend({ country: name.default(''), admin1: name.default('') }),
    )
    .default([]),
})

const values = z.array(z.number().nullable())
const forecastSchema = z.object({
  current: z.object({ temperature_2m: z.number().nullable(), weather_code: z.number().nullable() }),
  daily: z.object({
    weather_code: values,
    temperature_2m_max: values,
    temperature_2m_min: values,
    precipitation_probability_max: values,
  }),
})

/** Códigos WMO que usa Open-Meteo. */
const SKY = new Map<number, string>([
  [0, 'despejado'], [1, 'mayormente despejado'], [2, 'parcialmente nublado'], [3, 'nublado'],
  [45, 'niebla'], [48, 'niebla con escarcha'],
  [51, 'llovizna ligera'], [53, 'llovizna'], [55, 'llovizna intensa'], [56, 'llovizna helada'], [57, 'llovizna helada intensa'],
  [61, 'lluvia ligera'], [63, 'lluvia'], [65, 'lluvia fuerte'], [66, 'lluvia helada'], [67, 'lluvia helada fuerte'],
  [71, 'nevada ligera'], [73, 'nevada'], [75, 'nevada fuerte'], [77, 'granos de nieve'],
  [80, 'chubascos ligeros'], [81, 'chubascos'], [82, 'chubascos fuertes'], [85, 'chubascos de nieve'], [86, 'chubascos de nieve fuertes'],
  [95, 'tormenta'], [96, 'tormenta con granizo'], [99, 'tormenta con granizo fuerte'],
])

/** `null` si no hay ciudad o lo guardado no se puede leer. */
export async function savedCity(local: LocalState): Promise<City | null> {
  const stored = await local.get(CITY)
  try {
    return citySchema.safeParse(JSON.parse(stored ?? 'null')).data ?? null
  } catch {
    return null
  }
}

const rounded = (degrees: number) => Math.round(degrees * 100) / 100

/** `null` la olvida. */
export async function saveCity(local: LocalState, city: City | null): Promise<void> {
  const value = city && { ...city, latitude: rounded(city.latitude), longitude: rounded(city.longitude) }
  await local.set(CITY, JSON.stringify(value))
}

export async function searchCity(fetcher: typeof fetch, query: string, timeoutMs?: number): Promise<City[]> {
  const params = new URLSearchParams({ name: query, count: '5', language: 'es', format: 'json' })
  const text = await getText(fetcher, `https://geocoding-api.open-meteo.com/v1/search?${params}`, timeoutMs)
  const { results } = searchSchema.parse(JSON.parse(text))
  return results.map(({ admin1, country, name, latitude, longitude }) => ({ name, region: admin1, country, latitude, longitude }))
}

/** El clima de hoy en una línea. Lanza si no se puede consultar. */
export async function weatherLine(fetcher: typeof fetch, city: City, timeoutMs?: number): Promise<string> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${city.latitude}&longitude=${city.longitude}` +
    '&current=temperature_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=America%2FGuatemala&forecast_days=1'
  const { current, daily } = forecastSchema.parse(JSON.parse(await getText(fetcher, url, timeoutMs)))
  const part = (value: number | null | undefined, text: (rounded: number) => string) =>
    value === null || value === undefined ? [] : [text(Math.round(value))]
  const code = current.weather_code ?? daily.weather_code[0]
  const sky = SKY.get(code ?? -1)
  const parts = [
    ...part(current.temperature_2m, (degrees) => `${degrees} °C ahora`),
    ...part(daily.temperature_2m_min[0], (degrees) => `mínima ${degrees} °C`),
    ...part(daily.temperature_2m_max[0], (degrees) => `máxima ${degrees} °C`),
    ...(sky ? [sky] : []),
    ...part(daily.precipitation_probability_max[0], (percent) => `probabilidad de lluvia ${percent} %`),
  ]
  if (parts.length === 0) throw new Error('Pronóstico vacío')
  return `Clima en ${city.name}: ${parts.join(', ')} (Open-Meteo.com).`
}
