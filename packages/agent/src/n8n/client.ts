import { z } from 'zod'
import * as s from './schemas.js'

const FLOW_CODES = [
  'google_vencido',
  'google_error',
  'envio_incierto',
  'aprobacion_distinta',
  'envio_caducado',
  'datos_invalidos',
  'invitados_no_permitidos',
  'error_interno',
] as const

export type N8nErrorCode =
  | (typeof FLOW_CODES)[number]
  | 'n8n_apagado'
  | 'sin_respuesta'
  | 'token_rechazado'
  | 'error_n8n'
  | 'respuesta_invalida'

/** Con `envio_incierto` no se sabe si salió: no hay que reintentar sin preguntar. */
export class N8nError extends Error {
  override name = 'N8nError'
  constructor(
    readonly code: N8nErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Fallos en los que la petición nunca llegó a salir. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])

/** Lo que n8n tiene para sacar un envío; pasado ese plazo no lo manda, aunque estuviera en cola. */
const SEND_WINDOW_MS = 8_000

const UNCERTAIN = 'No se sabe si el envío salió. Revísalo en Google antes de repetirlo.'

/** Lo que Kairo pide a Google a través de n8n: un método por flujo. */
export interface N8nClient {
  newEmails(input: z.input<typeof s.newEmailsInput>): Promise<s.Email[]>
  readCalendar(input: z.input<typeof s.calendarInput>): Promise<s.GoogleEvent[]>
  createDraft(input: z.input<typeof s.mailInput>): Promise<z.output<typeof s.draftSchema>>
  createEvent(input: z.input<typeof s.eventInput>): Promise<z.output<typeof s.createdEventSchema>>
  createDocument(input: z.input<typeof s.documentInput>): Promise<z.output<typeof s.documentSchema>>
  sendEmail(input: z.input<typeof s.sendInput>): Promise<z.output<typeof s.sentSchema>>
  inviteEvent(input: z.input<typeof s.inviteInput>): Promise<z.output<typeof s.createdEventSchema>>
}

export type N8nOptions = { baseUrl: string; token: string; fetch?: typeof globalThis.fetch }

export function createN8nClient({ baseUrl, token, fetch = globalThis.fetch }: N8nOptions): N8nClient {
  // Un token con saltos de línea haría que `fetch` lo repitiera en su error.
  if (!/^[\x21-\x7e]+$/.test(token)) throw new N8nError('token_rechazado', 'El token de n8n no tiene un formato válido.')

  async function call<I extends object, O>(
    flow: string,
    inputSchema: z.ZodType<I>,
    input: unknown,
    output: z.ZodType<O>,
    sends = false,
  ): Promise<O> {
    const body = inputSchema.safeParse(input)
    if (!body.success) throw new N8nError('datos_invalidos', `Datos no válidos: ${z.prettifyError(body.error)}`)

    /** Después de mandar un envío, cualquier duda es `envio_incierto`. */
    const doubt = (code: N8nErrorCode, message: string) =>
      sends ? new N8nError('envio_incierto', UNCERTAIN) : new N8nError(code, message)

    let status: number
    let text: string
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/webhook/${flow}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Kairo-Token': token },
        body: JSON.stringify(sends ? { ...body.data, expiresAt: Date.now() + SEND_WINDOW_MS } : body.data),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      })
      status = response.status
      text = await response.text()
    } catch (error) {
      const cause = (error as { cause?: { code?: string } }).cause
      if (cause?.code && NOT_SENT.has(cause.code)) {
        throw new N8nError('n8n_apagado', 'n8n está apagado. Ábrelo con «npm run n8n:setup».')
      }
      throw doubt('sin_respuesta', 'n8n no respondió a tiempo o cortó la conexión.')
    }

    if (status === 401 || status === 403) {
      throw new N8nError('token_rechazado', 'n8n rechazó el token. Repite «npm run n8n:setup» y revisa N8N_TOKEN.')
    }
    if (status === 404) {
      throw new N8nError('error_n8n', `El flujo ${flow} no está activo. Repite «npm run n8n:setup».`)
    }
    if (status !== 200) throw doubt('error_n8n', `n8n falló (estado ${status}).`)

    const invalid = () => doubt('respuesta_invalida', 'n8n respondió con una forma inesperada.')
    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw invalid()
    }
    const reply = s.replySchema.safeParse(json)
    if (!reply.success) throw invalid()
    if (!reply.data.ok) {
      const { code: received, message } = reply.data.error
      const code = FLOW_CODES.find((known) => known === received)
      if (!code) throw invalid()
      throw new N8nError(code, message)
    }
    const data = output.safeParse(reply.data.data)
    if (!data.success) throw invalid()
    return data.data
  }

  return {
    newEmails: (input: z.input<typeof s.newEmailsInput>) =>
      call('correos-nuevos', s.newEmailsInput, input, z.array(s.emailSchema)),
    readCalendar: (input: z.input<typeof s.calendarInput>) =>
      call('calendario-leer', s.calendarInput, input, z.array(s.googleEventSchema)),
    createDraft: (input: z.input<typeof s.mailInput>) => call('correo-borrador', s.mailInput, input, s.draftSchema),
    createEvent: (input: z.input<typeof s.eventInput>) =>
      call('evento-crear', s.eventInput, input, s.createdEventSchema),
    createDocument: (input: z.input<typeof s.documentInput>) =>
      call('documento-crear', s.documentInput, input, s.documentSchema),
    sendEmail: (input: z.input<typeof s.sendInput>) => call('correo-enviar', s.sendInput, input, s.sentSchema, true),
    inviteEvent: (input: z.input<typeof s.inviteInput>) =>
      call('evento-invitar', s.inviteInput, input, s.createdEventSchema, true),
  }
}
