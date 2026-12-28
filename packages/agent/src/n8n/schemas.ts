import { z } from 'zod'

/** Sin saltos de línea ni separadores: un destinatario no puede colar otra cabecera. */
const address = z
  .string()
  .max(254)
  .regex(/^[^\s\p{Cc}@<>()[\]\\,;:"]+@[^\s\p{Cc}@<>()[\]\\,;:"]+\.[^\s\p{Cc}@<>()[\]\\,;:"]+$/u, 'Correo no válido.')
const line = z
  .string()
  .trim()
  .min(1)
  .max(250)
  .regex(/^[^\p{Cc}]*$/u, 'No se permiten saltos de línea.')
const instant = z.iso.datetime({ offset: true })

export const approvalSchema = z.strictObject({
  approvalId: z.uuid(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
})

export const newEmailsInput = z.strictObject({ since: instant, max: z.int().min(1).max(50).default(20) })
export const calendarInput = z.strictObject({ from: instant, to: instant })
export const mailInput = z.strictObject({
  to: z.array(address).min(1).max(20),
  cc: z.array(address).max(20).optional(),
  subject: line,
  text: z.string().max(100_000),
})
export const sendInput = mailInput.extend(approvalSchema.shape)
export const eventInput = z.strictObject({
  title: line,
  startsAt: instant,
  endsAt: instant,
  description: z.string().max(8_000).optional(),
  location: line.optional(),
})
export const inviteInput = eventInput.extend({ guests: z.array(address).min(1).max(50), ...approvalSchema.shape })
export const documentInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('documento'), title: line, text: z.string().max(100_000).optional() }),
  z.strictObject({
    type: z.literal('hoja'),
    title: line,
    rows: z.array(z.array(z.union([z.string(), z.number()])).max(50)).max(1_000).optional(),
  }),
  z.strictObject({
    type: z.literal('presentacion'),
    title: line,
    slides: z.array(z.strictObject({ title: line, text: z.string().max(5_000) })).max(50).optional(),
  }),
])

export const emailSchema = z.object({
  id: z.string(),
  from: z.string(),
  subject: z.string(),
  date: instant,
  text: z.string(),
})
/** Un evento cancelado puede llegar sin fechas: basta su id para retirarlo. */
export const googleEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['confirmado', 'cancelado']),
  allDay: z.boolean(),
  startsAt: instant.nullable(),
  endsAt: instant.nullable(),
})
export const draftSchema = z.object({ id: z.string() })
export const createdEventSchema = z.object({ id: z.string(), link: z.string() })
export const documentSchema = z.object({ id: z.string(), url: z.string(), type: z.enum(['documento', 'hoja', 'presentacion']) })
export const sentSchema = z.object({ id: z.string(), threadId: z.string() })

export const replySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
])

export type Email = z.infer<typeof emailSchema>
export type GoogleEvent = z.infer<typeof googleEventSchema>
