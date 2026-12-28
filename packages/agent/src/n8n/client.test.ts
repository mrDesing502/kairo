import { afterEach, describe, expect, it, vi } from 'vitest'
import { createN8nClient, N8nError } from './client.js'

const TOKEN = 'token-secreto-123'
const APPROVAL = { approvalId: '11111111-1111-4111-8111-111111111111', payloadHash: 'a'.repeat(64) }
const MAIL = { to: ['ana@example.com'], subject: 'Hola', text: 'Qué tal' }
const EVENT = { title: 'Junta', startsAt: '2027-01-05T15:00:00Z', endsAt: '2027-01-05T16:00:00Z' }

const json = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status })
const fails = (code: string) => async () => {
  throw new TypeError('fetch failed', { cause: { code } })
}
const client = (fetch: typeof globalThis.fetch) => createN8nClient({ baseUrl: 'http://127.0.0.1:5678', token: TOKEN, fetch })

async function errorOf(promise: Promise<unknown>): Promise<N8nError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  )
  if (!(error instanceof N8nError)) throw new Error('se esperaba un N8nError')
  expect(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain(TOKEN)
  return error
}

afterEach(() => vi.restoreAllMocks())

describe('createN8nClient', () => {
  it('manda el token en la cabecera, sin seguir redirecciones y con 30 segundos de espera', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const fetch = vi.fn<typeof globalThis.fetch>(json({ ok: true, data: [] }))
    await expect(client(fetch).newEmails({ since: '2027-01-01T00:00:00Z' })).resolves.toEqual([])
    expect(timeout).toHaveBeenCalledWith(30_000)
    const [url, init] = fetch.mock.calls[0] ?? []
    expect(url).toBe('http://127.0.0.1:5678/webhook/correos-nuevos')
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', headers: { 'X-Kairo-Token': TOKEN } })
    expect(JSON.parse(String(init?.body))).toEqual({ since: '2027-01-01T00:00:00Z', max: 20 })
  })

  it('solo los envíos llevan una caducidad de 8 segundos', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const bodies: Record<string, unknown>[] = []
    const api = client(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ ok: false, error: { code: 'envio_caducado', message: 'tarde' } }))
    })
    expect((await errorOf(api.sendEmail({ ...MAIL, ...APPROVAL }))).code).toBe('envio_caducado')
    await errorOf(api.inviteEvent({ ...EVENT, guests: ['a@b.co'], ...APPROVAL }))
    await errorOf(api.createDraft(MAIL))
    await errorOf(api.createEvent(EVENT))
    expect(bodies.map((body) => body.expiresAt)).toEqual([1_008_000, 1_008_000, undefined, undefined])
  })

  it('tiene un método por flujo', async () => {
    const paths: string[] = []
    const answers: Record<string, unknown> = {
      'calendario-leer': [{ id: 'e', title: 't', status: 'cancelado', allDay: false, startsAt: null, endsAt: null }],
      'correo-borrador': { id: 'd' },
      'evento-crear': { id: 'e', link: 'https://x' },
      'documento-crear': { id: 'f', url: 'https://x', type: 'hoja' },
      'correo-enviar': { id: 'm', threadId: 'h' },
      'evento-invitar': { id: 'e', link: 'https://x' },
    }
    const api = client(async (url) => {
      const path = String(url).split('/').pop() ?? ''
      paths.push(path)
      return new Response(JSON.stringify({ ok: true, data: answers[path] }))
    })
    await api.readCalendar({ from: '2027-01-01T00:00:00Z', to: '2027-01-02T00:00:00Z' })
    await api.createDraft(MAIL)
    await api.createEvent(EVENT)
    await api.createDocument({ type: 'hoja', title: 'Gastos', rows: [['a', 1]] })
    await api.sendEmail({ ...MAIL, ...APPROVAL })
    await api.inviteEvent({ ...EVENT, guests: ['ana@example.com'], ...APPROVAL })
    expect(paths).toEqual(Object.keys(answers))
  })

  it.each([
    ['destinatario con salto de línea', { ...MAIL, to: ['ana@example.com\r\nBcc: x@y.com'] }],
    ['asunto con salto de línea', { ...MAIL, subject: 'a\nBcc: x@y.com' }],
    ['sin destinatarios', { ...MAIL, to: [] }],
  ])('no envía nada con %s', async (_name, input) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    expect((await errorOf(client(fetch).createDraft(input))).code).toBe('datos_invalidos')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('un evento sin aprobación no admite invitados', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const input = { ...EVENT, guests: ['ana@example.com'] }
    expect((await errorOf(client(fetch).createEvent(input))).code).toBe('datos_invalidos')
    expect(fetch).not.toHaveBeenCalled()
  })

  const vencido = { ok: false, error: { code: 'google_vencido', message: 'El acceso a Google venció.' } }

  it.each([
    ['n8n apagado', fails('ECONNREFUSED'), 'n8n_apagado', 'n8n_apagado'],
    ['token rechazado (401)', json({}, 401), 'token_rechazado', 'token_rechazado'],
    ['token rechazado (403)', json('Authorization data is wrong!', 403), 'token_rechazado', 'token_rechazado'],
    ['flujo sin activar', json({}, 404), 'error_n8n', 'error_n8n'],
    ['acceso de Google vencido', json(vencido), 'google_vencido', 'google_vencido'],
    ['forma inesperada', json({ ok: true, data: 7 }), 'respuesta_invalida', 'envio_incierto'],
    ['texto que no es JSON', async () => new Response('<html>'), 'respuesta_invalida', 'envio_incierto'],
    ['error interno de n8n', json({ message: 'Error in workflow' }, 500), 'error_n8n', 'envio_incierto'],
    ['redirección', json({}, 302), 'error_n8n', 'envio_incierto'],
    ['conexión cortada', fails('ECONNRESET'), 'sin_respuesta', 'envio_incierto'],
    [
      'tiempo agotado',
      async () => {
        throw new DOMException('timeout', 'TimeoutError')
      },
      'sin_respuesta',
      'envio_incierto',
    ],
  ])('%s: distingue leer de enviar', async (_name, fetch, reading, sending) => {
    const spy = vi.fn<typeof globalThis.fetch>(fetch)
    const read = await errorOf(client(spy).newEmails({ since: '2027-01-01T00:00:00Z' }))
    expect(read.code).toBe(reading)
    expect(read.message.length).toBeGreaterThan(10)
    spy.mockClear()
    expect((await errorOf(client(spy).sendEmail({ ...MAIL, ...APPROVAL }))).code).toBe(sending)
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it.each(['envio_incierto', 'aprobacion_distinta', 'google_error'])('pasa el código %s del flujo', async (code) => {
    const api = client(json({ ok: false, error: { code, message: 'algo' } }))
    expect((await errorOf(api.inviteEvent({ ...EVENT, guests: ['a@b.co'], ...APPROVAL }))).code).toBe(code)
  })

  it('un token que no sirve como cabecera no aparece en el error', () => {
    expect(() => createN8nClient({ baseUrl: 'http://127.0.0.1:5678', token: `${TOKEN}\n`, fetch })).toThrowError(
      expect.objectContaining({ message: expect.not.stringContaining(TOKEN) }),
    )
  })
})
