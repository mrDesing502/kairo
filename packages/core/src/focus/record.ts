import { z } from 'zod'
import { recordEnvelopeSchema, type Kind, type Rec } from '../record/record.js'

export const instantSchema = z.iso.datetime({ precision: 3 })

/** Registro de un `kind` que llega de red o disco. */
export function recordSchema<F extends object>(kind: Kind, fields: z.ZodType<F>): z.ZodType<Rec<F>> {
  return recordEnvelopeSchema.transform((record, context) => {
    const parsed = fields.safeParse(record.fields)
    if (record.kind !== kind || !parsed.success) {
      context.addIssue({ code: 'custom', message: `No es un registro ${kind} válido` })
      return z.NEVER
    }
    return { ...record, fields: parsed.data, stamps: record.stamps as Rec<F>['stamps'] }
  })
}
