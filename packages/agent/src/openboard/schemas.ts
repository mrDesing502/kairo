import { z } from 'zod'

/** Sin `z.strictObject` en lo que llega: OpenBoard puede añadir campos. */

export const statusSchema = z.enum(['backlog', 'todo', 'doing', 'done'])
export const prioritySchema = z.enum(['none', 'low', 'medium', 'high', 'urgent'])

/** Una clave de proyecto empieza por letra; así ni parece una opción ni una referencia del lote. */
export const projectKeySchema = z.string().regex(/^[A-Z][A-Z0-9]*$/)
export const cardIdSchema = z.string().regex(/^[A-Z][A-Z0-9]*-[1-9]\d*$/)

/** OpenBoard recorta los títulos: uno en blanco no vale. */
export const titleSchema = z.string().refine((value) => value.trim() !== '')

/** No se le puede anteponer un espacio sin cambiarlo: lo que parece una referencia se rechaza. */
export const outsideIdSchema = z.string().regex(/^(?!\$\+?\d+\.)\S(.*\S)?$/)

export const agreedSchema = z.record(z.string(), z.json())
export type Agreed = z.infer<typeof agreedSchema>

export const positionSchema = z.int().nonnegative()

const due = z.union([z.iso.date(), z.literal(''), z.null()]).transform((value) => value ?? '')

export const patchSchema = z.strictObject({
  title: titleSchema.optional(),
  notes: z.string().optional(),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  due: due.optional(),
})

export const newCardSchema = z.strictObject({
  project: projectKeySchema,
  title: titleSchema,
  notes: z.string(),
  status: statusSchema,
  priority: prioritySchema,
  due: due.default(''),
  outsideId: outsideIdSchema,
  agreed: agreedSchema,
})

export const projectSchema = z.object({
  key: z.string(),
  name: z.string(),
  lanes: z.array(z.object({ name: z.string(), status: statusSchema })),
  open_tasks: z.int(),
  done_tasks: z.int(),
})

const summary = {
  id: cardIdSchema,
  title: z.string(),
  status: statusSchema,
  lane: z.string(),
  priority: prioritySchema,
  due: z.iso.date().nullable(),
  archived: z.boolean().default(false),
}

export const listedTaskSchema = z.object({ ...summary, has_notes: z.boolean().default(false) })

export const cardSchema = z.object({
  ...summary,
  notes: z.string(),
  project: z.string(),
  created_at: z.int(),
  completed_at: z.int().nullable(),
})

export const connectionSchema = z.object({
  id: cardIdSchema,
  connector: z.string(),
  outside_id: z.string(),
  agreed: z.unknown(),
  updated_at: z.int(),
  url: z.string(),
})

/** `entity_id` es el identificador interno de OpenBoard, no `BAN-2`. */
export const changeSchema = z.object({
  seq: z.int(),
  at: z.int(),
  actor: z.string(),
  entity: z.string(),
  entity_id: z.string(),
  project_id: z.string().nullish(),
  op: z.string(),
  field: z.string().optional(),
  old: z.unknown().optional(),
  new: z.unknown().optional(),
})

export const connectorStateSchema = z.object({ connector: z.string(), position: positionSchema })

export const batchReplySchema = z.object({ calls: z.int(), answers: z.array(z.unknown()) })

export type Project = z.infer<typeof projectSchema>
export type ListedTask = z.infer<typeof listedTaskSchema>
export type Card = z.infer<typeof cardSchema>
export type Connection = z.infer<typeof connectionSchema>
export type Change = z.infer<typeof changeSchema>
export type CardPatch = z.input<typeof patchSchema>
export type CardChange = { restore?: boolean; patch?: CardPatch; archive?: boolean }
export type NewCard = z.input<typeof newCardSchema>
