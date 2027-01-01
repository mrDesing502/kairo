import { taskSchema, type Repeat, type Store } from '@kairo/core'

export type Place = 'telefono' | 'nube' | 'mac'

export type TaskView = {
  id: string
  title: string
  dueOn: string | null
  dueTime: string | null
  repeat?: Repeat
  estimateMinutes?: number
  place: Place
  /** El servidor no la aceptó: sigue solo en el teléfono. */
  rejected: boolean
}

export type Views = { tasks: TaskView[]; counts: Record<Place, number> }

/** Las tareas abiertas, la más reciente primero, y dónde está cada una. */
export async function loadViews(store: Store): Promise<Views> {
  const [records, pending, aside] = await Promise.all([
    store.list('task'),
    store.pending(Number.MAX_SAFE_INTEGER),
    store.aside(),
  ])
  const unsent = new Set(pending.map((record) => record.id))
  const rejected = new Set(aside.local.filter((record) => record.kind === 'task').map((record) => record.id))

  const open = records.flatMap((record) => {
    const task = taskSchema.safeParse(record).data
    return task && (task.fields.status === 'pendiente' || task.fields.status === 'en_curso') ? [task] : []
  })
  open.sort((a, b) => (a.createdAt === b.createdAt ? 0 : a.createdAt > b.createdAt ? -1 : 1))

  const counts: Record<Place, number> = { telefono: 0, nube: 0, mac: 0 }
  const tasks = open.map(({ id, fields }): TaskView => {
    const here = unsent.has(id) || rejected.has(id)
    const place: Place = here ? 'telefono' : fields.openboardId ? 'mac' : 'nube'
    counts[place] += 1
    const { title, dueOn, dueTime, repeat, estimateMinutes } = fields
    const extra = { ...(repeat && { repeat }), ...(estimateMinutes && { estimateMinutes }) }
    return { id, title, dueOn, dueTime, place, rejected: rejected.has(id), ...extra }
  })
  return { tasks, counts }
}
