import {
  blocksFor,
  calendarEventSchema,
  countsFrom,
  createTaskLog,
  editRecord,
  editTask,
  findTasks,
  focusDayId,
  focusPassSchema,
  isOpen,
  readFocusDay,
  readSchedule,
  SCHEDULE_ID,
  taskLogSchema,
  taskMillis,
  taskSchema,
  trackTask,
  wallClock,
  type AnyRec,
  type Clock,
  type DayOf,
  type Device,
  type Store,
  type Task,
  type TaskLog,
} from '@kairo/core'
import { elapsedText } from './format.js'

type Deps = {
  store: Store
  clock: Clock
  device: Device
  now: () => Date
  newId: () => string
  syncLater: () => void
}

const IDLE = 'No estoy contando ninguna tarea.'

export function createTimer({ store, clock, device, now, newId, syncLater }: Deps) {
  /** Lo que corre. En memoria: al volver a abrir Kairo no hay nada corriendo. */
  let running: string | null = null
  let since: Date | null = null
  let open: TaskLog | null = null

  const findTask = async (id: string): Promise<Task | undefined> =>
    (await store.list('task')).flatMap((record) => taskSchema.safeParse(record).data ?? []).find((each) => each.id === id)

  async function total(id: string): Promise<number> {
    const logs = (await store.list('task_log')).flatMap((record) => taskLogSchema.safeParse(record).data ?? [])
    return taskMillis(logs, id)
  }

  async function loadDays() {
    const days = await store.list('focus_day')
    const config = readSchedule((await store.list('settings')).find((each) => each.id === SCHEDULE_ID))
    const events = (await store.list('event')).flatMap((each) => calendarEventSchema.safeParse(each).data ?? [])
    const passes = (await store.list('focus_pass')).flatMap((each) => focusPassSchema.safeParse(each).data ?? [])
    const day: DayOf = (date) => {
      const state = readFocusDay(days.find((each) => each.id === focusDayId(date)))
      return { state, blocks: blocksFor(date, config, events, state) }
    }
    return { day, passes }
  }

  function halt() {
    if (open) syncLater()
    running = since = open = null
  }

  /** Anota lo trabajado desde el tic anterior. */
  async function track(): Promise<void> {
    if (running === null) return
    const task = await findTask(running)
    // También si la completó o archivó otro equipo.
    if (!task || !isOpen(task)) return halt()
    const moment = now()
    const spans = since ? trackTask({ since, now: moment, ...(await loadDays()) }) : []
    since = moment

    let closed = false
    for (const span of spans) {
      if (open?.fields.end === span.start) {
        open = editRecord(open, { end: span.end }, clock)
      } else {
        closed ||= open !== null
        open = createTaskLog({ task: task.id, device, ...span }, { id: newId(), createdAt: span.start, clock })
      }
      await store.saveLocal(open as unknown as AnyRec)
    }
    if (open && open.fields.end !== moment.toISOString()) {
      closed = true
      open = null
    }
    // No en cada tic: solo cuando un tramo ya no va a crecer.
    if (closed) syncLater()
  }

  /** Deja de contar y dice cuánto lleva la tarea. */
  async function pause(id: string): Promise<string> {
    const task = await findTask(id)
    halt()
    return `Paré «${task?.fields.title ?? ''}»: lleva ${elapsedText(await total(id))}.`
  }

  return {
    track,
    total,
    /** Al salir, el tramo abierto se cierra y se envía. */
    async finish(): Promise<void> {
      await track()
      halt()
    },

    async start(task: Task): Promise<string> {
      const { title, status } = task.fields
      if (running === task.id) return `Ya estoy contando «${title}»: lleva ${elapsedText(await total(task.id))}.`
      const stopped = running === null ? [] : [await pause(running)]
      if (status !== 'en_curso') {
        await store.saveLocal(editTask(task, { status: 'en_curso' }, clock) as unknown as AnyRec)
        syncLater()
      }
      running = task.id
      since = now()
      const { day, passes } = await loadDays()
      const from = countsFrom(since, day, passes)
      const started = from
        ? `Empiezo a contar «${title}» a las ${wallClock(new Date(from)).time}: ahora es descanso, reunión o pausa.`
        : `Empiezo a contar: ${title}`
      return [...stopped, started].join('\n')
    },

    async stop(query: string): Promise<string> {
      const task = running === null ? undefined : await findTask(running)
      if (!task) return IDLE
      if (query !== '' && findTasks([task], query).length === 0) {
        return `No estoy contando «${query}»: ahora cuento «${task.fields.title}».`
      }
      return pause(task.id)
    },

    async status(): Promise<string> {
      const task = running === null ? undefined : await findTask(running)
      return task ? `Llevas ${elapsedText(await total(task.id))} en «${task.fields.title}».` : IDLE
    },
  }
}
