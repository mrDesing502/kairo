import { z } from 'zod'
import { createRecord, editRecord, recordEnvelopeSchema, type Rec } from '../record/record.js'
import type { Clock } from '../record/stamp.js'

export const DEVICES = ['pc', 'mac', 'telefono'] as const
export type Device = (typeof DEVICES)[number]

const isoDate = z.iso.date()
const instant = z.iso.datetime({ precision: 3 })

/** Cada cuánto se repite. `day` recuerda el 31 al pasar por febrero. */
const repeatSchema = z.discriminatedUnion('every', [
  z.object({ every: z.literal('dia') }),
  z.object({ every: z.literal('semana') }),
  z.object({ every: z.literal('mes'), day: z.int().min(1).max(31) }),
])
export type Repeat = z.infer<typeof repeatSchema>

const shape = {
  title: z.string().trim().min(1).max(200),
  notes: z.string(),
  project: z.string().nullable(),
  priority: z.literal([1, 2, 3]),
  dueOn: isoDate.nullable(),
  dueTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida').nullable(),
  estimateMinutes: z.int().positive().nullable(),
  assignee: z.enum([...DEVICES, 'cualquiera']),
  status: z.enum(['pendiente', 'en_curso', 'hecha', 'archivada']),
  doneAt: instant.nullable(),
  topOn: isoDate.nullable(),
  source: z.enum(['voz', 'texto', 'correo', 'calendario', 'proyecto']),
  /** La tarjeta del tablero de la Mac. Sin valor: nunca llegó allí. */
  openboardId: z.string().optional(),
  /** Minutos antes de la hora para un aviso anticipado. */
  remindBefore: z.int().min(1).max(1440).nullable().optional(),
  /** Hasta cuándo se pospuso el aviso; la fecha límite no cambia. */
  snoozedUntil: instant.nullable().optional(),
  /** Un solo campo, para que la fusión lo tome entero. */
  repeat: repeatSchema.nullable().optional(),
}
/** Admite campos que añada otra versión de la app. */
const storedFields = z.looseObject(shape)

export type TaskFields = z.infer<z.ZodObject<typeof shape>>
export type Task = Rec<TaskFields>

const timeNeedsDate = (fields: { dueOn: string | null; dueTime: string | null }) =>
  fields.dueTime === null || fields.dueOn !== null
const TIME_WITHOUT_DATE = { message: 'Una hora necesita una fecha', path: ['dueTime'] }

export const taskFieldsSchema: z.ZodType<TaskFields> = storedFields.refine(timeNeedsDate, TIME_WITHOUT_DATE)

/**
 * Tarea que llega de red o disco. No exige que la hora tenga fecha: la fusión por campos puede juntar
 * una hora puesta en un equipo con la fecha borrada en otro, y esa tarea no debe perderse.
 */
export const taskSchema: z.ZodType<Task> = recordEnvelopeSchema.transform((record, context) => {
  const fields = storedFields.safeParse(record.fields)
  if (record.kind !== 'task') {
    context.addIssue({ code: 'custom', message: 'No es una tarea', path: ['kind'] })
  }
  if (!fields.success) {
    for (const issue of fields.error.issues) {
      context.addIssue({ code: 'custom', message: issue.message, path: ['fields', ...issue.path] })
    }
    return z.NEVER
  }
  return { ...record, fields: fields.data }
})

export const TASK_DEFAULTS: Readonly<Omit<TaskFields, 'title'>> = {
  notes: '',
  project: null,
  priority: 2,
  dueOn: null,
  dueTime: null,
  estimateMinutes: null,
  assignee: 'cualquiera',
  status: 'pendiente',
  doneAt: null,
  topOn: null,
  source: 'texto',
}

export function createTask(
  input: Partial<TaskFields> & { title: string },
  { id, createdAt, clock }: { id: string; createdAt: string; clock: Clock },
): Task {
  const given = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined))
  const fields = taskFieldsSchema.parse({ ...TASK_DEFAULTS, ...given })
  return taskSchema.parse(createRecord('task', id, fields, clock, instant.parse(createdAt)))
}

export function editTask(task: Task, patch: Partial<TaskFields>, clock: Clock): Task {
  const clean = patch.title === undefined ? patch : { ...patch, title: patch.title.trim() }
  // Los dos cambian juntos y solo por completeTask y reopenTask.
  const { status, doneAt } = clean
  const current = task.fields.status
  if (status !== undefined && status !== current && (status === 'hecha' || current === 'hecha')) {
    throw new Error('Para completar o reabrir una tarea usa completeTask o reopenTask')
  }
  if (doneAt !== undefined && doneAt !== task.fields.doneAt) {
    throw new Error('doneAt solo lo fijan completeTask y reopenTask')
  }
  const next = editRecord(task, clean, clock)
  if (next === task) return task

  taskSchema.parse(next)
  // Solo se exige al tocar fecha u hora, para que una tarea que ya llegó así de la fusión se pueda editar.
  if ((patch.dueOn !== undefined || patch.dueTime !== undefined) && !timeNeedsDate(next.fields)) {
    taskFieldsSchema.parse(next.fields)
  }
  return next
}

/** `status` y `doneAt` llevan siempre el mismo sello, así la fusión nunca mezcla uno de cada equipo. */
function setStatus(task: Task, status: TaskFields['status'], doneAt: string | null, clock: Clock): Task {
  clock.observe(task.stamps.status)
  clock.observe(task.stamps.doneAt)
  const stamp = clock.tick()
  return {
    ...task,
    fields: { ...task.fields, status, doneAt },
    stamps: { ...task.stamps, status: stamp, doneAt: stamp },
  }
}

export function completeTask(task: Task, clock: Clock, nowIso: string): Task {
  const doneAt = instant.parse(nowIso)
  return task.fields.status === 'hecha' ? task : setStatus(task, 'hecha', doneAt, clock)
}

export function reopenTask(task: Task, clock: Clock): Task {
  const open = task.fields.status === 'pendiente' && task.fields.doneAt === null
  return open ? task : setStatus(task, 'pendiente', null, clock)
}
