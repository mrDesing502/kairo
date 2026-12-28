import {
  addDays,
  calendarEventSchema,
  patchRecord,
  startOfDay,
  suggestionId,
  suggestionSchema,
  createRecord,
  wallClock,
  type AnyRec,
  type Clock,
  type Device,
  type Store,
  type Writer,
} from '@kairo/core'
import { cleanText, summarizeEmails } from '../claude/digest.js'
import type { runClaude } from '../claude/runner.js'
import { N8nError, type N8nClient } from '../n8n/client.js'
import type { Email, GoogleEvent } from '../n8n/schemas.js'
import type { LocalState } from '../store/sqlite-store.js'

const DAYS = 14
const MAX_EMAILS = 50
const CLAUDE_TIMEOUT_MS = 45_000
/** Hasta cuándo se leyeron correos, y cuáles fueron los últimos. */
const SINCE = 'google.emails.since'
const SEEN = 'google.emails.seen'

export type GoogleDeps = {
  n8n: Pick<N8nClient, 'readCalendar' | 'newEmails'>
  run: typeof runClaude
  clock: Clock
  sha256: (text: string) => string
}

type Read<T> = { data: T } | { warning: string }

export type GoogleReading = {
  calendar: Read<{ from: string; to: string; events: GoogleEvent[] }>
  emails: Read<{ fresh: Email[]; all: Email[]; at: string }>
}

/** Lo que no llegue a tiempo se descarta: así nunca escribe tarde. */
async function within<T>(timeoutMs: number, work: () => Promise<T>): Promise<Read<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<Read<T>>((resolve) => {
    timer = setTimeout(() => resolve({ warning: 'Google tardó demasiado en responder.' }), timeoutMs)
  })
  const attempt = work().then(
    (data): Read<T> => ({ data }),
    (error: unknown): Read<T> => ({ warning: error instanceof N8nError ? error.message : 'No se pudo leer Google.' }),
  )
  return Promise.race([attempt, timeout]).finally(() => clearTimeout(timer))
}

function seenIds(stored: string | null): Set<string> {
  try {
    const ids: unknown = JSON.parse(stored ?? '[]')
    return new Set(Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Solo lee. */
export async function readGoogle(n8n: GoogleDeps['n8n'], local: LocalState, now: () => Date, timeoutMs: number): Promise<GoogleReading> {
  const [calendar, emails] = await Promise.all([
    within(timeoutMs, async () => {
      const { date } = wallClock(now())
      const from = new Date(startOfDay(date)).toISOString()
      const to = new Date(startOfDay(addDays(date, DAYS))).toISOString()
      return { from, to, events: await n8n.readCalendar({ from, to }) }
    }),
    within(timeoutMs, async () => {
      const at = now()
      const since = (await local.get(SINCE)) ?? new Date(at.getTime() - 86_400_000).toISOString()
      const seen = seenIds(await local.get(SEEN))
      const all = await n8n.newEmails({ since, max: MAX_EMAILS })
      // Gmail busca por segundos: lo del borde puede volver.
      return { all, fresh: all.filter((email) => !seen.has(email.id)), at: at.toISOString() }
    }),
  ])
  return { calendar, emails }
}

const instant = (value: string | null) => (value === null ? undefined : new Date(value).toISOString())

async function applyCalendar(
  { from, to, events }: { from: string; to: string; events: GoogleEvent[] },
  store: Store,
  writer: Writer,
  sha256: GoogleDeps['sha256'],
): Promise<boolean> {
  const saved = new Map((await store.list('event')).map((record) => [record.id, record]))
  const changes: AnyRec[] = []
  const patch = (id: string, record: AnyRec | undefined, fields: Record<string, unknown>) => {
    const next = patchRecord(record, 'event', id, record?.fields ?? {}, fields, writer)
    if (next) changes.push(next)
  }

  const present = new Set<string>()
  for (const event of events) {
    const id = `event:${sha256(event.id)}`
    present.add(id)
    const record = saved.get(id)
    if (event.status === 'cancelado') {
      // Puede llegar sin fechas ni título: solo cambia el estado.
      if (record) patch(id, record, { status: 'cancelado' })
      continue
    }
    const startsAt = instant(event.startsAt)
    const endsAt = instant(event.endsAt)
    if (!startsAt || !endsAt) continue
    patch(id, record, { title: cleanText(event.title), startsAt, endsAt, allDay: event.allDay, status: event.status, source: 'google' })
  }

  // La respuesta es completa: lo de Google que falta en el rango se borró o se movió.
  for (const [id, record] of saved) {
    const fields = calendarEventSchema.safeParse(record).data?.fields
    if (!fields || fields.source !== 'google' || present.has(id)) continue
    if (fields.status === 'confirmado' && fields.startsAt < to && fields.endsAt > from) patch(id, record, { status: 'cancelado' })
  }

  for (const record of changes) await store.saveLocal(record)
  return changes.length > 0
}

type ApplyDeps = Omit<GoogleDeps, 'n8n'> & { store: Store; local: LocalState; device: Device; now: () => Date }

async function applyEmails(
  { fresh, all, at }: { fresh: Email[]; all: Email[]; at: string },
  { store, local, device, now, run, clock, sha256 }: ApplyDeps,
): Promise<{ wrote: boolean; warnings: string[] }> {
  const warnings = all.length >= MAX_EMAILS ? [`Llegaron ${MAX_EMAILS} correos o más: puede haber alguno sin resumir.`] : []
  let wrote = false
  if (fresh.length > 0) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CLAUDE_TIMEOUT_MS)
    const digest = await summarizeEmails(fresh, run, { signal: controller.signal, now }).finally(() => clearTimeout(timer))
    if (digest.mode === 'simple') warnings.push('Claude no pudo resumir los correos: muestro remitente y asunto.')

    const writer = { clock, createdAt: digest.createdAt }
    // Las sugerencias primero: si algo falla, `since` no avanza y la próxima vez se repite sin duplicar.
    const known = new Set((await store.list('suggestion')).map((record) => record.id))
    for (const { title, ref } of digest.suggestions) {
      const id = suggestionId('correo', ref, sha256)
      if (known.has(id)) continue
      const fields = { title, source: 'correo' as const, ref, project: null }
      const suggestion = suggestionSchema.parse(createRecord('suggestion', id, fields, clock, digest.createdAt))
      await store.saveLocal(suggestion as unknown as AnyRec)
    }
    // Un resumen por equipo: nadie más lo escribe y sus campos no se mezclan.
    const id = `digest:${wallClock(now()).date}:${device}`
    const current = (await store.list('digest')).find((record) => record.id === id)
    const next = patchRecord(current, 'digest', id, current?.fields ?? {}, digest, writer)
    if (next) await store.saveLocal(next)
    wrote = true
  }
  await local.set(SEEN, JSON.stringify(all.map((email) => email.id)))
  await local.set(SINCE, at)
  return { wrote, warnings }
}

/** Calendario y correos van por separado: si uno falla, el otro sigue. */
export async function applyGoogle({ calendar, emails }: GoogleReading, deps: ApplyDeps): Promise<{ wrote: boolean; warnings: string[] }> {
  const warnings: string[] = []
  let wrote = false

  if ('warning' in calendar) warnings.push(calendar.warning)
  else {
    try {
      wrote = await applyCalendar(calendar.data, deps.store, { clock: deps.clock, createdAt: deps.now().toISOString() }, deps.sha256)
    } catch {
      warnings.push('No se pudo guardar el calendario.')
    }
  }

  if ('warning' in emails) warnings.push(emails.warning)
  else {
    try {
      const result = await applyEmails(emails.data, deps)
      wrote ||= result.wrote
      warnings.push(...result.warnings)
    } catch {
      warnings.push('No se pudo guardar el resumen de correos.')
    }
  }
  return { wrote, warnings: [...new Set(warnings)] }
}
