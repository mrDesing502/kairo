import {
  buildBriefing,
  calendarEventSchema,
  readDigest,
  taskSchema,
  wallClock,
  type Briefing,
  type Device,
  type Store,
  type SyncState,
} from '@kairo/core'
import { readMorning, writeMorning, type MorningDeps } from '../morning/morning.js'
import type { LocalState } from '../store/sqlite-store.js'
import { applyGoogle, readGoogle, type GoogleDeps } from './google.js'

/** El último día que se inició en este equipo. */
export const DAY_STARTED = 'day.started'
const DAY_GREETED = 'day.greeted'
const TIMEOUT_MS = 10_000

export type StartDayCloud = {
  sync(): Promise<SyncState>
  /** Si este equipo es el dueño del día. */
  claim(day: string): Promise<boolean>
}

export type StartDayDeps = {
  store: Store
  local: LocalState
  /** `null` si Kairo trabaja solo en este equipo. */
  cloud: StartDayCloud | null
  device: Device
  now: () => Date
  timeoutMs?: number
  /** `null` o ausente si n8n no está configurado. */
  google?: GoogleDeps | null
  /** `null` o ausente: sin clima ni noticias, y sin red. */
  morning?: MorningDeps | null
}

const WARNINGS: Partial<Record<SyncState, string>> = {
  sin_conexion: 'Sin conexión: uso la última copia.',
  sin_sesion: 'No has entrado (/entrar): uso la última copia.',
  pausado: 'El proyecto de Supabase está pausado: uso la última copia.',
  reloj: 'La hora de este equipo está adelantada: corrígela para sincronizar.',
  lleno: 'La nube está llena: lo nuevo se queda en este equipo.',
  error: 'No se pudo sincronizar: uso la última copia.',
}

/** Sin respuesta del servidor `won` es `null`. */
type Claim = { won: boolean | null; warning?: string }

/** Sincronizar y reclamar el día comparten un solo plazo. */
async function claimDay(cloud: StartDayCloud, day: string, timeoutMs: number): Promise<Claim> {
  // El `catch` cubre también lo que falle después del plazo.
  const attempt = (async (): Promise<Claim> => {
    const state = await cloud.sync()
    const warning = WARNINGS[state]
    if (state !== 'al_dia' && state !== 'error' && state !== 'lleno') return { won: null, warning }
    return { won: await cloud.claim(day), warning }
  })().catch((): Claim => ({ won: null, warning: WARNINGS.error }))

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Claim>((resolve) => {
    timer = setTimeout(
      () => resolve({ won: null, warning: 'La sincronización tardó demasiado: uso la última copia.' }),
      timeoutMs,
    )
  })
  return Promise.race([attempt, timeout]).finally(() => clearTimeout(timer))
}

/** `wrote`: la lectura de Google dejó algo por sincronizar. */
export async function startDay(deps: StartDayDeps): Promise<Briefing & { wrote: boolean }> {
  const { store, local, cloud, device, now, timeoutMs = TIMEOUT_MS, google, morning } = deps
  const day = wallClock(now()).date
  // Se lee a la vez que se sincroniza, y se aplica después.
  const reading = google ? readGoogle(google.n8n, local, now, timeoutMs) : null
  // Solo si aquí falta el saludo completo. Nunca rechaza: puede quedar sin esperar.
  const outside =
    morning && (await local.get(DAY_GREETED)) !== day ? readMorning(morning.fetch, local, now(), timeoutMs) : null
  const { won, warning }: Claim = cloud ? await claimDay(cloud, day, timeoutMs) : { won: null }

  // Sin el servidor, el saludo completo es para el primer inicio del día en este equipo.
  const first =
    won === null ? (await local.get(DAY_STARTED)) !== day : won && (await local.get(DAY_GREETED)) !== day
  await local.set(DAY_STARTED, day)
  if (first) await local.set(DAY_GREETED, day)

  const [read, extra] = await Promise.all([
    google && reading ? reading.then((data) => applyGoogle(data, { ...google, store, local, device, now })) : null,
    first && morning && outside ? outside.then((data) => writeMorning(data, morning.run)) : null,
  ])

  const records = await store.list('task')
  const tasks = records.flatMap((record) => taskSchema.safeParse(record).data ?? [])
  const events = (await store.list('event')).flatMap((record) => calendarEventSchema.safeParse(record).data ?? [])
  const unreadable = records.length - tasks.length
  const briefing = buildBriefing({
    now: now(),
    first,
    device,
    tasks,
    events,
    digest: readDigest(await store.list('digest')),
    warnings: [
      ...(warning ? [warning] : []),
      ...(read?.warnings ?? []),
      ...(extra?.warnings ?? []),
      ...(unreadable > 0 ? [`Omití tareas guardadas que no se pueden leer: ${unreadable}.`] : []),
    ],
  })
  return { ...briefing, summary: [...briefing.summary, ...(extra?.lines ?? [])], wrote: read?.wrote ?? false }
}
