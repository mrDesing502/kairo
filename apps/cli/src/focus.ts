import { DAY_STARTED, type LocalState } from '@kairo/agent'
import {
  blocksFor,
  calendarEventSchema,
  createFocusLog,
  createFocusPass,
  editFocusDay,
  editRecord,
  editSchedule,
  focusAt,
  focusDayId,
  focusPassSchema,
  PAUSE_MINUTES,
  pomodoroSchema,
  readFocusDay,
  readSchedule,
  SCHEDULE_ID,
  targetsOf,
  trackFocus,
  wallClock,
  type AnyRec,
  type Block,
  type Clock,
  type Command,
  type Device,
  type FocusAction,
  type FocusDay,
  type FocusLog,
  type Store,
} from '@kairo/core'

type Deps = {
  store: Store
  local: LocalState
  clock: Clock
  device: Device
  now: () => Date
  newId: () => string
  syncLater: () => void
}

type Permit = Extract<Command, { kind: 'permiso' }>

const USAGE = 'Para cambiar el pomodoro: /horario 25/5 o /horario 50/10.'
const NOTHING_BLOCKED = 'Ahora no hay nada bloqueado.'

const KIND_NAMES: Record<Block['kind'], string> = {
  plan: 'Saludo y plan',
  enfoque: 'Enfoque',
  pausa: 'Pausa',
  libre: 'Libre',
  reunion: 'Reunión',
  cierre: 'Cierre del día',
}
const BLOCK_NAMES: Readonly<Record<string, string>> = {
  desayuno: 'Desayuno',
  almuerzo: 'Almuerzo',
  margen: 'Margen libre',
}

function blockName({ id, kind }: Block): string {
  const group = id.split('/')[0] ?? id
  if (kind === 'enfoque') {
    const number = /^enfoque-(\d+)$/.exec(group)?.[1]
    return number ? `Enfoque ${number}` : 'Enfoque'
  }
  return BLOCK_NAMES[group] ?? KIND_NAMES[kind]
}

/** Hora de Guatemala de un instante. La medianoche que cierra el día es `24:00`. */
function hour(instant: string | Date): string {
  const { time } = wallClock(new Date(instant))
  return time === '00:00' ? '24:00' : time
}

const later = (from: Date, minutes: number) => new Date(from.getTime() + minutes * 60_000).toISOString()

export function createFocusCommands({ store, local, clock, device, now, newId, syncLater }: Deps) {
  /** El tic anterior y el tramo que sigue abierto. En memoria: lo que pasa cerrado no cuenta. */
  let since: Date | null = null
  let open: FocusLog | null = null

  /** Todo lo guardado que decide el bloqueo en este momento. */
  async function load() {
    const moment = now()
    const day = wallClock(moment).date
    const dayRecord = (await store.list('focus_day')).find((each) => each.id === focusDayId(day))
    const scheduleRecord = (await store.list('settings')).find((each) => each.id === SCHEDULE_ID)
    const events = (await store.list('event')).flatMap((each) => calendarEventSchema.safeParse(each).data ?? [])
    const passes = (await store.list('focus_pass')).flatMap((each) => focusPassSchema.safeParse(each).data ?? [])
    const state = readFocusDay(dayRecord)
    const config = readSchedule(scheduleRecord)
    const blocks = blocksFor(day, config, events, state)
    const status = focusAt(moment, blocks, state, passes, device, config.blockedTargets)
    // Lo que bloquearía sin pausas ni permisos: con uno vigente aún se puede terminar o alargar.
    const due = focusAt(moment, blocks, { ...state, pausedUntil: null }, [], device, config.blockedTargets)
    return { moment, day, dayRecord, scheduleRecord, state, config, passes, blocks, status, due }
  }

  type Loaded = Awaited<ReturnType<typeof load>>

  async function save(record: AnyRec) {
    await store.saveLocal(record)
    syncLater()
  }

  async function change({ dayRecord, day, moment }: Loaded, patch: Partial<FocusDay>) {
    const record = editFocusDay(dayRecord, day, patch, { clock, createdAt: moment.toISOString() })
    if (record) await save(record)
  }

  function describeStatus({ state, status }: Pick<Loaded, 'state' | 'status'>): string {
    if (state.dayOff) return 'Hoy es día libre. Sin bloqueo.'
    const until = status.until === null ? 'el resto del día' : `hasta las ${hour(status.until)}`
    return status.blocked ? `Bloqueado ${until}: ${status.targets.join(', ')}.` : `Sin bloqueo ${until}.`
  }

  async function pomodoro(argument: string): Promise<string> {
    const match = /^(\d{1,3})\/(\d{1,3})$/.exec(argument)
    const parsed = pomodoroSchema.safeParse({ focus: Number(match?.[1]), rest: Number(match?.[2]) })
    if (!parsed.success) return `No entendí esos minutos. ${USAGE}`
    const { scheduleRecord, moment } = await load()
    const writer = { clock, createdAt: moment.toISOString() }
    const record = editSchedule(scheduleRecord, { pomodoro: parsed.data }, writer)
    if (record) await save(record)
    return `Pomodoro: ${parsed.data.focus}/${parsed.data.rest}.`
  }

  /** Anota el enfoque real desde el tic anterior. Solo desde que se inicia el día en este equipo. */
  async function track(): Promise<void> {
    if ((await local.get(DAY_STARTED)) !== wallClock(now()).date) {
      since = open = null
      return
    }
    const { moment, blocks, state, passes, config } = await load()
    const targets = config.blockedTargets[device]
    const spans = since ? trackFocus({ since, now: moment, blocks, state, passes, targets }) : []
    since = moment

    let closed = false
    for (const span of spans) {
      if (open?.fields.block === span.block && open.fields.end === span.start) {
        open = editRecord(open, { end: span.end }, clock)
      } else {
        closed ||= open !== null
        open = createFocusLog({ device, ...span }, { id: newId(), createdAt: span.start, clock })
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

  return {
    track,
    /** Al salir, el tramo abierto se cierra y se envía. */
    async finish(): Promise<void> {
      await track()
      if (open) syncLater()
    },

    async schedule(argument: string): Promise<string> {
      if (argument) return pomodoro(argument)
      const { blocks, status, state } = await load()
      if (blocks.length === 0) return state.dayOff ? 'Hoy es día libre.' : 'Hoy no hay bloques.'
      return blocks
        .map((block) => {
          const mark = block.id === status.block?.id ? '>' : ' '
          const optional = block.optional ? ` (opcional${state.optionalAccepted ? '' : ', sin aceptar'})` : ''
          const effect = block.blocked ? 'bloquea' : 'libre'
          return `${mark} ${block.start}–${block.end} ${blockName(block)}${optional} · ${effect}`
        })
        .join('\n')
    },

    async focus(argument: string): Promise<string> {
      const loaded = await load()
      if (argument === '') return describeStatus(loaded)
      if (argument.toLowerCase() !== 'aceptar') return 'Usa /enfoque o /enfoque aceptar.'
      if (loaded.state.dayOff) return 'Hoy es día libre.'
      if (!loaded.blocks.some((block) => block.optional)) return 'Hoy no hay bloque opcional.'
      if (loaded.state.optionalAccepted) return 'Ya estaba aceptado el bloque opcional de hoy.'
      await change(loaded, { optionalAccepted: true })
      return 'Aceptado el bloque opcional de hoy.'
    },

    async act(action: FocusAction): Promise<string> {
      const loaded = await load()
      const { moment, due, state } = loaded
      switch (action) {
        case 'pausar': {
          if (!due.blocked) return NOTHING_BLOCKED
          const pausedUntil = later(moment, PAUSE_MINUTES)
          await change(loaded, { pausedUntil })
          return `Enfoque en pausa hasta las ${hour(pausedUntil)}.`
        }
        case 'terminar': {
          if (!due.blocked) return NOTHING_BLOCKED
          await change(loaded, { endedAt: moment.toISOString() })
          const after = await load()
          return `Bloque terminado. ${describeStatus(after)}`
        }
        case 'reanudar': {
          await change(loaded, { pausedUntil: null, endedAt: null, dayOff: false })
          return `Enfoque reanudado. ${describeStatus(await load())}`
        }
        case 'dia_libre': {
          if (state.dayOff) return 'Hoy ya es día libre.'
          await change(loaded, { dayOff: true })
          return 'Hoy es día libre: no bloqueo nada.'
        }
      }
    },

    async permit({ target, reason, minutes }: Permit): Promise<string> {
      const { moment, due } = await load()
      if (target === null) {
        if (!due.blocked) return NOTHING_BLOCKED
      } else if (!targetsOf(target).some((each) => due.targets.includes(each))) {
        return `Ahora ${target} no está bloqueado.`
      }
      const until = later(moment, minutes)
      const pass = createFocusPass({ target, reason, until }, { id: newId(), createdAt: moment.toISOString(), clock })
      await save(pass as unknown as AnyRec)
      return `Permiso ${target === null ? '' : `para ${target} `}hasta las ${hour(until)}.`
    },
  }
}
