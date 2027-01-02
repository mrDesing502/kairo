import type { runClaude } from '../claude/runner.js'
import type { LocalState } from '../store/sqlite-store.js'
import { newsLines, readHeadlines, type Headline } from './news.js'
import { savedCity, weatherLine } from './weather.js'

/** Clima y noticias del saludo. Nada de esto se guarda ni se sincroniza. */
export type MorningDeps = {
  fetch: typeof fetch
  /** `null`: los titulares salen tal cual. */
  run: typeof runClaude | null
}

type Weather = { line: string } | { warning: string }

export type MorningReading = { weather: Weather; headlines: Headline[]; warnings: string[] }

async function readWeather(fetcher: typeof fetch, local: LocalState, timeoutMs: number): Promise<Weather> {
  try {
    const city = await savedCity(local)
    if (!city) return { line: 'Clima: configura tu ciudad con /clima ciudad <nombre>.' }
    return { line: await weatherLine(fetcher, city, timeoutMs) }
  } catch {
    return { warning: 'No pude consultar el clima.' }
  }
}

/** Solo lee. Nunca lanza. */
export async function readMorning(fetcher: typeof fetch, local: LocalState, now: Date, timeoutMs: number): Promise<MorningReading> {
  const [weather, news] = await Promise.all([readWeather(fetcher, local, timeoutMs), readHeadlines(fetcher, now, timeoutMs)])
  return { weather, ...news }
}

export async function writeMorning(
  { weather, headlines, warnings }: MorningReading,
  run: MorningDeps['run'],
): Promise<{ lines: string[]; warnings: string[] }> {
  const news = await newsLines(headlines, run)
  return {
    lines: [...('line' in weather ? [weather.line] : []), ...news.lines],
    warnings: [...('warning' in weather ? [weather.warning] : []), ...warnings, ...news.warnings],
  }
}
