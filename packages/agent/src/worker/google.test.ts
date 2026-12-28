import { blocksFor, createClock, createMemoryStore, DEFAULT_SCHEDULE, calendarEventSchema, dismissSuggestion, suggestionSchema, type AnyRec } from '@kairo/core'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClaudeOptions, ClaudeResult } from '../claude/runner.js'
import { N8nError, type N8nClient } from '../n8n/client.js'
import type { Email, GoogleEvent } from '../n8n/schemas.js'
import type { LocalState } from '../store/sqlite-store.js'
import { startDay, type StartDayCloud } from './daily.js'

// 28 de diciembre de 2026 es lunes; 07:00 en Guatemala.
const START = new Date('2026-12-28T13:00:00.000Z')
const SENTINEL = 'CENTINELA-CUERPO-7731'

const event = (id: string, extra: Partial<GoogleEvent> = {}): GoogleEvent => ({
  id,
  title: 'Reunión',
  status: 'confirmado',
  allDay: false,
  startsAt: '2026-12-28T15:00:00Z',
  endsAt: '2026-12-28T16:00:00Z',
  ...extra,
})

const email = (id: string): Email => ({ id, from: 'Ana', subject: `Asunto ${id}`, date: START.toISOString(), text: SENTINEL })

const summary: ClaudeResult = { ok: true, text: '', data: { lines: ['Ana pide el informe.'], suggestions: [{ email: 1, title: 'Enviar informe' }] } }

function setup() {
  let now = START
  const values = new Map<string, string>()
  const local: LocalState = { get: async (key) => values.get(key) ?? null, set: async (key, value) => void values.set(key, value) }
  const store = createMemoryStore()
  const save = vi.spyOn(store, 'saveLocal')
  const n8n = {
    readCalendar: vi.fn<N8nClient['readCalendar']>(async () => [event('e1')]),
    newEmails: vi.fn<N8nClient['newEmails']>(async () => [email('m1')]),
  }
  const run = vi.fn<(opts: ClaudeOptions) => Promise<ClaudeResult>>(async () => summary)
  const clock = createClock('pc', () => now.getTime())
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
  const start = (cloud: StartDayCloud | null = null) =>
    startDay({ store, local, cloud, device: 'pc', now: () => now, google: { n8n, run, clock, sha256 } })
  const events = async () => (await store.list('event')).map((record) => calendarEventSchema.parse(record))
  const meetings = async () =>
    blocksFor('2026-12-28', DEFAULT_SCHEDULE, await events(), { dayOff: false, pausedUntil: null, endedAt: null, optionalAccepted: false })
      .filter((block) => block.kind === 'reunion')
      .map((block) => `${block.start}-${block.end}`)
  const later = () => (now = new Date(now.getTime() + 3_600_000))
  return { store, local, save, n8n, run, clock, start, events, meetings, later, values }
}

afterEach(() => vi.useRealTimers())

describe('lectura de Google al iniciar el día', () => {
  it('pide 14 días desde hoy y guarda eventos, resumen y sugerencias sin el cuerpo de los correos', async () => {
    const { store, n8n, start, meetings } = setup()
    const briefing = await start()
    expect(n8n.readCalendar).toHaveBeenCalledWith({ from: '2026-12-28T06:00:00.000Z', to: '2027-01-11T06:00:00.000Z' })
    expect(n8n.newEmails).toHaveBeenCalledWith({ since: '2026-12-27T13:00:00.000Z', max: 50 })
    expect(briefing.wrote).toBe(true)
    expect(briefing.summary.join('\n')).toContain('Ana pide el informe.')
    expect(await meetings()).toEqual(['09:00-10:00'])
    const pending = await store.pending(100)
    expect(pending.map((record) => record.kind).sort()).toEqual(['digest', 'event', 'suggestion'])
    expect(pending.find((record) => record.kind === 'digest')?.id).toBe('digest:2026-12-28:pc')
    const suggestion = suggestionSchema.parse(pending.find((record) => record.kind === 'suggestion'))
    expect(suggestion.fields).toEqual({ title: 'Enviar informe', source: 'correo', ref: 'm1', project: null })
    expect(JSON.stringify(pending)).not.toContain(SENTINEL)
  })

  it('una segunda lectura igual no escribe nada ni toca el resumen', async () => {
    const { n8n, run, save, start, later } = setup()
    await start()
    save.mockClear()
    later()
    const briefing = await start()
    expect(save).not.toHaveBeenCalled()
    expect(briefing.wrote).toBe(false)
    expect(run).toHaveBeenCalledTimes(1)
    expect(n8n.newEmails).toHaveBeenLastCalledWith({ since: START.toISOString(), max: 50 })
    expect(briefing.summary.join('\n')).toContain('Ana pide el informe.')
  })

  it.each<[string, GoogleEvent[]]>([
    ['cancelado sin fechas', [event('e1', { status: 'cancelado', startsAt: null, endsAt: null, title: '' })]],
    ['movido fuera del rango o borrado', []],
  ])('un evento %s deja de afectar el horario', async (_name, next) => {
    const { n8n, start, meetings, events, later } = setup()
    await start()
    n8n.readCalendar.mockResolvedValue(next)
    later()
    await start()
    expect(await meetings()).toEqual([])
    expect((await events())[0]?.fields).toMatchObject({ status: 'cancelado', title: 'Reunión' })
  })

  it('ignora un cancelado desconocido y no toca lo de otro origen ni lo de fuera del rango', async () => {
    const { store, clock, n8n, start, events } = setup()
    const fields = { title: 'x', allDay: false, status: 'confirmado' }
    const stamp = clock.tick()
    const record = (id: string, extra: object): AnyRec => {
      const all = { ...fields, ...extra }
      return { kind: 'event', id, createdAt: START.toISOString(), fields: all, stamps: Object.fromEntries(Object.keys(all).map((key) => [key, stamp])) }
    }
    await store.saveLocal(record('propio', { startsAt: '2026-12-28T18:00:00.000Z', endsAt: '2026-12-28T19:00:00.000Z' }))
    await store.saveLocal(record('viejo', { source: 'google', startsAt: '2026-12-27T18:00:00.000Z', endsAt: '2026-12-27T19:00:00.000Z' }))
    n8n.readCalendar.mockResolvedValue([event('nunca', { status: 'cancelado', startsAt: null, endsAt: null })])
    await start()
    expect((await events()).map((each) => [each.id, each.fields.status])).toEqual([['propio', 'confirmado'], ['viejo', 'confirmado']])
  })

  it('una sugerencia descartada no revive', async () => {
    const { store, clock, n8n, values, start, later } = setup()
    await start()
    const [first] = await store.list('suggestion')
    await store.saveLocal(dismissSuggestion(suggestionSchema.parse(first), clock) as unknown as AnyRec)
    // Sin los apuntes de este equipo, el mismo correo vuelve como nuevo.
    values.clear()
    n8n.newEmails.mockResolvedValue([email('m1')])
    later()
    await start()
    expect((await store.list('suggestion')).map((record) => record.fields.status)).toEqual(['descartada'])
  })

  it('no repite los correos del borde y avisa si llegan 50', async () => {
    const { n8n, run, start, later } = setup()
    n8n.newEmails.mockResolvedValue(Array.from({ length: 50 }, (_, index) => email(`m${index}`)))
    expect((await start()).warnings.join(' ')).toContain('50 correos o más')
    n8n.newEmails.mockResolvedValue([email('m0'), email('nuevo')])
    later()
    await start()
    expect(run.mock.calls[1]?.[0].prompt).toContain('Asunto nuevo')
    expect(run.mock.calls[1]?.[0].prompt).not.toContain('Asunto m0')
  })

  it('si falla el calendario no borra eventos y los correos siguen', async () => {
    const { n8n, start, meetings, later } = setup()
    await start()
    n8n.readCalendar.mockRejectedValue(new N8nError('google_vencido', 'El acceso a Google venció o no está conectado.'))
    n8n.newEmails.mockResolvedValue([email('m2')])
    later()
    const briefing = await start()
    expect(await meetings()).toEqual(['09:00-10:00'])
    expect(briefing.warnings).toEqual(['El acceso a Google venció o no está conectado.'])
    expect(briefing.wrote).toBe(true)
  })

  it('si los dos fallan igual sale un solo aviso y `since` no avanza', async () => {
    const { n8n, values, save, start } = setup()
    const off = new N8nError('n8n_apagado', 'n8n está apagado.')
    n8n.readCalendar.mockRejectedValue(off)
    n8n.newEmails.mockRejectedValue(off)
    expect((await start()).warnings).toEqual(['n8n está apagado.'])
    expect(save).not.toHaveBeenCalled()
    expect([...values.keys()].filter((key) => key.startsWith('google.'))).toEqual([])
  })

  it('si no se pudo guardar el resumen, `since` no avanza', async () => {
    const { n8n, save, values, start } = setup()
    n8n.readCalendar.mockResolvedValue([])
    save.mockRejectedValue(new Error('disco'))
    expect((await start()).warnings.join(' ')).toContain('No se pudo guardar')
    expect(values.has('google.emails.since')).toBe(false)
  })

  it('una lectura que llega tarde no escribe nada', async () => {
    vi.useFakeTimers()
    const { n8n, save, start } = setup()
    const slow = <T>(value: T) => () => new Promise<T>((resolve) => setTimeout(() => resolve(value), 20_000))
    n8n.readCalendar.mockImplementation(slow([event('e1')]))
    n8n.newEmails.mockImplementation(slow([email('m1')]))
    const result = start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await result).warnings).toEqual(['Google tardó demasiado en responder.'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(save).not.toHaveBeenCalled()
  })

  it('lee en paralelo con la sincronización y aplica después de ella', async () => {
    vi.useFakeTimers()
    const { n8n, save, start } = setup()
    const sync = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5_000))
      return 'al_dia' as const
    }
    const result = start({ sync, claim: async () => true })
    await vi.advanceTimersByTimeAsync(4_999)
    expect(n8n.readCalendar).toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await result
    expect(save).toHaveBeenCalled()
  })

  it('a los 45 segundos cancela a Claude y sale en modo simple', async () => {
    vi.useFakeTimers()
    const { run, start } = setup()
    let signal: AbortSignal | undefined
    run.mockImplementation((opts) => {
      signal = opts.signal
      return new Promise((resolve) => opts.signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelado', detail: '' })))
    })
    const result = start()
    await vi.advanceTimersByTimeAsync(44_999)
    expect(signal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(signal?.aborted).toBe(true)
    const briefing = await result
    expect(briefing.summary.join('\n')).toContain('Ana: Asunto m1')
    expect(briefing.warnings.join(' ')).toContain('Claude')
  })

  it('con Claude en su límite el día sigue en modo simple', async () => {
    const { run, start, store } = setup()
    run.mockResolvedValue({ ok: false, reason: 'limite', detail: '' })
    const briefing = await start()
    expect(briefing.summary.join('\n')).toContain('Ana: Asunto m1')
    expect(await store.list('suggestion')).toEqual([])
    expect((await store.list('digest'))[0]?.fields.mode).toBe('simple')
  })
})
