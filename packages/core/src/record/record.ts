import { z } from 'zod'
import { canonical } from './canonical.js'
import { stampSchema, type Clock, type Stamp } from './stamp.js'

export const KINDS = ['task', 'suggestion', 'event', 'digest', 'settings', 'focus_day', 'focus_pass', 'focus_log', 'task_log'] as const
export type Kind = (typeof KINDS)[number]

export type Rec<F> = { kind: Kind; id: string; createdAt: string; fields: F; stamps: Record<keyof F, Stamp> }
export type AnyRec = Rec<Record<string, unknown>>

/** Sobre de un registro que llega de red o disco. Los campos de cada `kind` se validan aparte. */
export const recordEnvelopeSchema = z
  .object({
    kind: z.enum(KINDS),
    id: z.string().min(1).max(200),
    // Siempre UTC y con milisegundos (`toISOString()`), para que el texto ordene igual que el instante.
    createdAt: z.iso.datetime({ precision: 3 }),
    fields: z.record(z.string(), z.json()),
    stamps: z.record(z.string(), stampSchema),
  })
  .refine(
    ({ fields, stamps }) =>
      Object.keys(fields).length === Object.keys(stamps).length &&
      Object.keys(fields).every((key) => Object.hasOwn(stamps, key)),
    { message: 'Los sellos no coinciden con los campos', path: ['stamps'] },
  )

export function createRecord<F extends object>(
  kind: Kind,
  id: string,
  fields: F,
  clock: Clock,
  createdAt: string,
): Rec<F> {
  const stamp = clock.tick()
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined)
  return {
    kind,
    id,
    createdAt,
    fields: Object.fromEntries(entries) as F,
    stamps: Object.fromEntries(entries.map(([key]) => [key, stamp])) as Record<keyof F, Stamp>,
  }
}

/** Sella solo lo que cambia. Si nada cambia devuelve el mismo registro. `undefined` significa «sin cambio». */
export function editRecord<F extends object>(rec: Rec<F>, patch: Partial<F>, clock: Clock): Rec<F> {
  const fields = rec.fields as Record<string, unknown>
  const stamps = rec.stamps as Record<string, Stamp>
  const changed = Object.entries(patch).filter(
    ([key, value]) =>
      value !== undefined && !(Object.hasOwn(fields, key) && canonical(fields[key]) === canonical(value)),
  )
  if (changed.length === 0) return rec

  // El sello nuevo debe superar al que reemplaza, aunque venga de un equipo con la hora adelantada.
  for (const [key] of changed) {
    const previous = Object.hasOwn(stamps, key) ? stamps[key] : undefined
    if (previous !== undefined) clock.observe(previous)
  }
  const stamp = clock.tick()

  return {
    ...rec,
    fields: { ...rec.fields, ...Object.fromEntries(changed) },
    stamps: { ...rec.stamps, ...Object.fromEntries(changed.map(([key]) => [key, stamp])) },
  }
}
