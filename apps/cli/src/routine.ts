import { DAY_STARTED, startDay, type GoogleDeps, type LocalState, type MorningDeps, type Notifier, type StartDayCloud } from '@kairo/agent'
import {
  acceptSuggestion,
  addDays,
  buildClosing,
  dismissSuggestion,
  dueInstant,
  dueReminders,
  editTask,
  focusLogSchema,
  focusMinutes,
  focusPassSchema,
  isOpen,
  rankTasks,
  readPlanSuggestions,
  reminderWindow,
  statusOf,
  suggestionSchema,
  taskLogSchema,
  taskMillis,
  taskSchema,
  wallClock,
  type AnyRec,
  type Briefing,
  type Clock,
  type Closing,
  type Device,
  type Store,
  type Suggestion,
  type Task,
} from '@kairo/core'
import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { describeTask, elapsedText } from './format.js'

/** Preguntas de la rutina que esperan un «sí» o un «no». */
export type RoutineQuestion = { kind: 'empezar'; ids: string[] } | { kind: 'manana'; ids: string[]; day: string }

export type RoutineReply = { text: string; ask?: RoutineQuestion }

type Deps = {
  store: Store
  local: LocalState
  clock: Clock
  device: Device
  now: () => Date
  sha256: (text: string) => string
  /** `null` si Kairo trabaja solo en este equipo. */
  cloud: StartDayCloud | null
  /** `null` sin n8n. */
  google: Pick<GoogleDeps, 'n8n' | 'run'> | null
  /** `null` con la hora simulada: sin clima ni noticias. */
  morning: MorningDeps | null
  /** Desde dónde se leen las rutas relativas. */
  baseDir: string
  syncLater: () => void
  /** Las notificaciones del sistema; sin ellas, los avisos solo salen en la terminal. */
  notifier?: Pick<Notifier, 'show'>
}

const REMINDERS_CHECKED = 'reminders.checked'
const MAX_PLAN_BYTES = 1_000_000
const SUGGESTIONS_USAGE =
  'Usa /sugerencias, /sugerencias leer <archivo> [@proyecto], /sugerencias aceptar <n> o /sugerencias descartar <n>.'
const NO_SUGGESTIONS = 'No hay sugerencias nuevas. Para sacarlas de un plan: /sugerencias leer <archivo> [@proyecto]'

const asRecord = (value: Task | Suggestion) => value as unknown as AnyRec

const bullets = (title: string, items: string[]) =>
  items.length > 0 ? [`${title} (${items.length}):`, ...items.map((item) => `- ${item}`)] : [`${title}: nada.`]

const numbered = (tasks: Task[]) => tasks.map((task, index) => `  ${index + 1}. ${describeTask(task)}`)

function briefingText({ greeting, warnings, summary }: Briefing): string[] {
  return [greeting, ...warnings.map((warning) => `Aviso: ${warning}`), ...summary]
}

function duration(minutes: number): string {
  const long = minutes >= 60 ? ` (${Math.floor(minutes / 60)} h ${minutes % 60} min)` : ''
  return `${minutes} min${long}`
}

function closingText(
  day: string,
  { done, pending, movedToTomorrow, focusMinutes, passes }: Closing,
  timed: string[],
): string[] {
  const permits = passes.map(({ createdAt, fields }) => {
    const [from, to] = [createdAt, fields.until].map((instant) => wallClock(new Date(instant)).time)
    const reason = fields.reason ? `: ${fields.reason}` : ''
    return `${from}–${to} ${fields.target ?? 'todo'}${reason}`
  })
  return [
    `Cierre del día ${day}`,
    ...bullets('Hecho', done.map(describeTask)),
    ...bullets('Pendiente', pending.map(describeTask)),
    `Enfoque: ${duration(focusMinutes)}`,
    ...(timed.length > 0 ? bullets('Tiempo medido', timed) : []),
    ...bullets('Permisos', permits),
    ...(movedToTomorrow.length > 0 ? ['Pasa a mañana:', ...movedToTomorrow.map((task) => `- ${describeTask(task)}`)] : []),
  ]
}

/** «, a las 10:00» cuando la tarea vence después del aviso. */
function dueSuffix(task: Task, at: string): string {
  const due = dueInstant(task.fields)
  if (due === null || due <= Date.parse(at)) return ''
  const { date, time } = wallClock(new Date(due))
  const noticed = wallClock(new Date(at)).date
  if (date === noticed) return `, a las ${time}`
  return date === addDays(noticed, 1) ? `, mañana a las ${time}` : `, el ${date} a las ${time}`
}

/** El texto de un plan y el nombre del proyecto según su carpeta, o `null` si no se puede leer. */
function readPlan(path: string): { markdown: string; folder: string } | null {
  try {
    const info = statSync(path)
    if (!info.isFile() || info.size > MAX_PLAN_BYTES) return null
    const parent = dirname(path)
    const folder = basename(parent).toLowerCase() === 'docs' ? basename(dirname(parent)) : basename(parent)
    return { markdown: readFileSync(path, 'utf8'), folder: folder || 'proyecto' }
  } catch {
    return null
  }
}

export function createRoutineCommands({ store, local, clock, device, now, sha256, cloud, google, morning, baseDir, syncLater, notifier }: Deps) {
  /** Los ids de la última lista de sugerencias mostrada: a ellos se refieren los números. */
  let shown: string[] = []
  /** Las tareas del último grupo de recordatorios: a ellas se refiere «en 10 minutos». */
  let reminded: string[] = []

  const today = () => wallClock(now()).date
  const loadTasks = async (): Promise<Task[]> =>
    (await store.list('task')).flatMap((record) => taskSchema.safeParse(record).data ?? [])
  const loadSuggestions = async (): Promise<Suggestion[]> =>
    (await store.list('suggestion')).flatMap((record) => suggestionSchema.safeParse(record).data ?? [])

  function propose(tasks: Task[]): RoutineReply {
    if (tasks.length === 0) return { text: '' }
    return {
      text: ['Propuestas para hoy:', ...numbered(tasks), '¿Empezamos con estas? (s/n)'].join('\n'),
      ask: { kind: 'empezar', ids: tasks.map((task) => task.id) },
    }
  }

  async function listSuggestions(): Promise<string> {
    const pending = (await loadSuggestions())
      .filter((each) => statusOf(each) === 'nueva')
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
    shown = pending.map((each) => each.id)
    if (pending.length === 0) return NO_SUGGESTIONS
    const lines = pending.map(({ fields }, index) => {
      const project = fields.project ? ` · ${fields.project}` : ''
      return `  ${index + 1}. ${fields.title}${project}`
    })
    return ['Sugerencias:', ...lines].join('\n')
  }

  async function readFrom(argument: string): Promise<string> {
    const [, path = argument, project] = /^(.*?)\s+@(\S+)$/.exec(argument) ?? []
    const file = path.replace(/^(["'])(.*)\1$/, '$2')
    const plan = readPlan(resolve(baseDir, file))
    if (!plan) return `No pude leer «${file}»: debe ser un archivo de texto de hasta 1 MB.`
    const known = new Set((await store.list('suggestion')).map((record) => record.id))
    const source = { sha256, clock, createdAt: now().toISOString() }
    const found = readPlanSuggestions(plan.markdown, project ?? plan.folder, source)
    const fresh = found.filter((each) => !known.has(each.id))
    for (const suggestion of fresh) await store.saveLocal(asRecord(suggestion))
    if (fresh.length > 0) syncLater()
    return `Casillas sin marcar: ${found.length}; nuevas: ${fresh.length}.\n${await listSuggestions()}`
  }

  async function decide(action: 'aceptar' | 'descartar', number: string): Promise<string> {
    if (shown.length === 0) return 'Primero mira la lista con /sugerencias.'
    const id = /^\d+$/.test(number) ? shown[Number(number) - 1] : undefined
    const suggestion = (await loadSuggestions()).find((each) => each.id === id)
    if (!suggestion) return `Escribe un número del 1 al ${shown.length}.`
    const { title } = suggestion.fields
    const status = statusOf(suggestion)
    if (status === 'descartada') return `Ya estaba descartada: ${title}`
    if (action === 'descartar') {
      if (status === 'aceptada') return `Ya estaba aceptada: ${title}`
      await store.saveLocal(asRecord(dismissSuggestion(suggestion, clock)))
      syncLater()
      return `Descartada: ${title}`
    }
    const accepted = acceptSuggestion(suggestion, clock)
    // La tarea que ya existe no se toca.
    const exists = (await store.list('task')).some((record) => record.id === accepted.task.id)
    if (!exists) await store.saveLocal(asRecord(accepted.task))
    if (status !== 'aceptada') await store.saveLocal(asRecord(accepted.suggestion))
    syncLater()
    return exists ? `Ya estaba aceptada: ${title}` : `Anotado: ${describeTask(accepted.task)}`
  }

  return {
    async start(): Promise<RoutineReply> {
      const briefing = await startDay({ store, local, cloud, device, now, morning, google: google && { ...google, clock, sha256 } })
      if (briefing.wrote) syncLater()
      const proposal = propose(briefing.proposals)
      return { text: [...briefingText(briefing), proposal.text].filter(Boolean).join('\n'), ask: proposal.ask }
    },

    async priorities(): Promise<RoutineReply> {
      const day = today()
      const ranked = rankTasks(await loadTasks(), device, day)
      const chosen = ranked.filter((task) => task.fields.topOn === day)
      if (chosen.length > 0) return { text: ['Prioridades de hoy:', ...chosen.map((task) => `- ${describeTask(task)}`)].join('\n') }
      if (ranked.length === 0) return { text: 'No hay tareas pendientes.' }
      return propose(ranked.slice(0, 3))
    },

    async closing(): Promise<RoutineReply> {
      const day = today()
      const logs = (await store.list('focus_log')).flatMap((record) => focusLogSchema.safeParse(record).data ?? [])
      const passes = (await store.list('focus_pass')).flatMap((record) => focusPassSchema.safeParse(record).data ?? [])
      const tasks = await loadTasks()
      const closing = buildClosing({ day, tasks, focusMinutes: focusMinutes(logs, day), passes })
      const spent = (await store.list('task_log')).flatMap((record) => taskLogSchema.safeParse(record).data ?? [])
      const timed = tasks.flatMap(({ id, fields }) => {
        const ms = taskMillis(spent, id, day)
        return ms > 0 ? [`${fields.title}: ${elapsedText(ms)}`] : []
      })
      const text = closingText(day, closing, timed)
      if (closing.movedToTomorrow.length === 0) return { text: text.join('\n') }
      return {
        text: [...text, '¿Paso lo pendiente de hoy a mañana? (s/n)'].join('\n'),
        ask: { kind: 'manana', ids: closing.movedToTomorrow.map((task) => task.id), day },
      }
    },

    async suggestions(argument: string): Promise<string> {
      if (!argument) return listSuggestions()
      const [, verb = '', rest = ''] = /^(\S+)\s*(.*)$/.exec(argument) ?? []
      switch (verb.toLowerCase()) {
        case 'leer':
          return rest ? readFrom(rest) : SUGGESTIONS_USAGE
        case 'aceptar':
          return decide('aceptar', rest)
        case 'descartar':
          return decide('descartar', rest)
        default:
          return SUGGESTIONS_USAGE
      }
    },

    /** `null` si la línea no es un sí ni un no. */
    async answer(question: RoutineQuestion, line: string): Promise<string | null> {
      if (/^(n|no)$/i.test(line)) return 'De acuerdo, lo dejo como está.'
      if (!/^(s|si|sí)$/i.test(line)) return null
      // Solo cambia `topOn`: la fecha límite es del usuario.
      const topOn = question.kind === 'empezar' ? today() : addDays(question.day, 1)
      const chosen = (await loadTasks()).filter((task) => question.ids.includes(task.id) && isOpen(task))
      for (const task of chosen) await store.saveLocal(asRecord(editTask(task, { topOn }, clock)))
      syncLater()
      return question.kind === 'empezar' ? 'Listo: son sus prioridades de hoy.' : 'Listo: quedan para mañana.'
    },

    /** Los avisos que tocan. El instante revisado se guarda antes de mostrarlos. */
    async reminders(): Promise<string[]> {
      const window = reminderWindow(await local.get(REMINDERS_CHECKED), now())
      if (!window) return []
      const tasks = await loadTasks()
      await local.set(REMINDERS_CHECKED, window.to.toISOString())
      const found = dueReminders(tasks, window.from, window.to, device)
      if (found.length > 0) reminded = found.map(({ taskId }) => taskId)
      const due = found.map(({ taskId, at }) => {
        const task = tasks.find((each) => each.id === taskId)
        return {
          title: `Recordatorio (${wallClock(new Date(at)).time})`,
          body: task ? `${task.fields.title}${dueSuffix(task, at)}` : '',
        }
      })
      const [first] = due
      // Una sola por vez: al abrir Kairo tarde pueden juntarse muchos.
      if (first) {
        notifier?.show(
          due.length === 1 ? first : { title: `${due.length} recordatorios`, body: due.map(({ body }) => body).join(' · ') },
        )
      }
      return due.map(({ title, body }) => `${title}: ${body}`)
    },

    reminded: (): readonly string[] => reminded,

    /** Si hoy ya se inició el día en este equipo. */
    started: async (day: string) => (await local.get(DAY_STARTED)) === day,
  }
}
