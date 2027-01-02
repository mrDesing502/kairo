import {
  hasTestScript,
  isApprovedProject,
  readOutput,
  type GoogleDeps, type MorningDeps,
  type History,
  type LocalState,
  type Notifier,
  type PlannerModel,
  type runClaude,
  type SessionKey,
} from '@kairo/agent'
import {
  addDays,
  completeTask,
  createTask,
  dueInstant,
  durationText,
  editTask,
  findTasks,
  isOpen,
  nextOccurrence,
  nextTask,
  parseCommand,
  readMemoryPhrase,
  rankTasks,
  readDuration,
  readRoutineRequest,
  startOfDay,
  taskSchema,
  wallClock,
  type AnyRec,
  type Clock,
  type Command,
  type Delay,
  type Device,
  type OrderQueue,
  type Outbox,
  type RoutineAction,
  type Store,
  type SyncState,
  type Task,
  type TaskFields,
} from '@kairo/core'
import { createCommandKeyCommands, type CommandKeyQuestion, type CommandKeyReply } from './command-key.js'
import { createAccessCommands, type AccessQuestion, type AccessReply } from './access.js'
import { describeTask, elapsedText } from './format.js'
import { createFlow, type FlowQuestion, type FlowReply } from './flow.js'
import { createFocusCommands } from './focus.js'
import { createMemoryCommands, type MemoryDeps, type MemoryQuestion } from './memory.js'
import { createOrderCommands, type OrderQuestion, type OrderReply } from './orders.js'
import { createOwnRoutineCommands, type OwnRoutineQuestion } from './own-routines.js'
import { planNotice, planOrder, readjustPlan, showPlan } from './plan.js'
import { createProposalCommands, type ProposalQuestion } from './proposal.js'
import { createRoutineCommands, type RoutineQuestion, type RoutineReply } from './routine.js'
import { renderOutput } from './show.js'
import { createTimer } from './timer.js'
import type { BoardControl } from './board.js'
import { createWeatherCommands } from './weather.js'
import type { WorkControl } from './work.js'

export type Cloud = {
  /** `null` si entró; si no, el motivo para mostrar. */
  signIn(email: string, password: string): Promise<string | null>
  syncNow(): Promise<SyncState>
  state(): SyncState
  /** Si este equipo es el dueño del día, para el saludo completo. */
  claimDay?(day: string, device: Device): Promise<boolean>
}

export type AppDeps = {
  store: Store & { damaged?(): number }
  local: LocalState
  clock: Clock
  cloud: Cloud | null
  queue: OrderQueue | null
  /** Claude para proponer y dividir; `null` o sin valor: aquí no se le llama. */
  planner?: typeof runClaude | null
  /** Muestra algo antes de que llegue la respuesta. */
  announce?: (text: string) => void
  /** Correos y calendario por n8n. */
  google?: Pick<GoogleDeps, 'n8n' | 'run'> | null
  /** Clima y noticias; `null` o sin valor: no se sale a la red. */
  morning?: MorningDeps | null
  /** La memoria de Boost IA; `null` o sin valor: no se sale a la red. */
  memory?: MemoryDeps | null
  outbox: Outbox
  sha256: (text: string) => string
  device: Device
  now: () => Date
  newId: () => string
  /** Desde dónde se leen las rutas relativas. */
  baseDir?: string
  /** Lo que Kairo ha hecho en este equipo. */
  history?: History
  /** La carpeta de datos en uso: nunca se aprueba ni se lee. */
  dataFolder?: string
  /** El ejecutor de este equipo; sin él, no toma órdenes. */
  work?: WorkControl
  /** El tablero de OpenBoard; solo en la Mac. */
  board?: BoardControl
  /** Las notificaciones del sistema, en la Mac y en la PC. */
  notifier?: Notifier
  /** La del ejecutor de este equipo: solo se muestra en pantalla. */
  sessionKey?: Pick<SessionKey, 'phrase'>
  /** Solo con la hora simulada (`--ahora`): adelanta el reloj. */
  simulation?: { advance(ms: number): void }
}

/** `hidden`: la siguiente línea no debe verse al escribirla. */
export type Reply = { text: string; hidden?: boolean; exit?: boolean }

type Action = 'completar' | 'archivar' | 'empezar' | { posponer: Delay } | { avisar: number } | { duracion: number } | { dividir: PlannerModel }

const whichQuestion = (action: Action) => {
  if (typeof action === 'string') return `¿Cuál quieres ${action}?`
  if ('duracion' in action) return '¿A cuál le cambio la duración?'
  if ('dividir' in action) return '¿Cuál quieres dividir?'
  return 'posponer' in action ? '¿Cuál quieres posponer?' : '¿De cuál quieres que te avise antes?'
}

/** La pregunta que espera respuesta. */
type Question =
  | { kind: 'correo' }
  | { kind: 'clave'; email: string }
  | { kind: 'cual'; action: Action; ids: string[] }
  | { kind: 'guardar'; title: string }
  | { kind: 'duracion'; id: string }
  | OrderQuestion
  | CommandKeyQuestion
  | RoutineQuestion
  | AccessQuestion
  | ProposalQuestion
  | FlowQuestion
  | OwnRoutineQuestion
  | MemoryQuestion

const HELP = `Escribe lo que necesites, por ejemplo:
  anota pagar la luz mañana
  qué sigue · qué tengo para hoy · mis tareas
  ya terminé pagar la luz
  pausa el enfoque · termina el enfoque · reanuda el enfoque · día libre
  dame 5 minutos · necesito YouTube para <motivo>
  recuérdame llamar a Ana mañana a las 3, 15 minutos antes · avísame 10 minutos antes de llamar a Ana
  pospón llamar a Ana 10 minutos · tras un recordatorio: en 10 minutos · mañana
  anota informe 2 horas (si no dices cuánto, pregunto) · cambia la duración de informe a 30 minutos
  empiezo informe · cuánto llevo · paro
  anota sacar la basura cada lunes a las 7 de la noche (también: cada día, cada mes el 5)
  organiza mi día · me atrasé · ayúdame a planear mi día
  divide el informe en partes (al proponer o dividir puedes añadir «con Opus»)
  en <proyecto>, <pedido> (hasta el push, paso a paso; admite «con Opus» al final)
  cómo va el trabajo · sigue con el trabajo · deja el trabajo
  buenos días · buenas noches · mis prioridades · mis sugerencias · qué clima hace
  cuando diga modo estudio: empiezo leer, qué sigue · mis rutinas · deja la rutina
  qué sé de <tema> · busca en mis notas <tema> (con Boost IA Atlas abierto)
  guarda en mi memoria: <texto> (te muestro el destino y pregunto)
Comandos: /entrar /sync /estado /lista /archivar <texto> /ayuda /salir
Horario: /horario [25/5|50/10] · /enfoque [aceptar]
Rutina: /iniciar-dia · /prioridades · /plan [reajustar] · /plan proponer · /cierre
  /sugerencias [leer <archivo> [@proyecto] | aceptar <n> | descartar <n>]
  /clima [ciudad <nombre> | elegir <n> | quitar]: el clima de tu ciudad
  /rutinas [quitar <n>]: tus rutinas propias
Órdenes para que trabajen tus computadoras:
  /pedir [correo:|documento:|evento:] [@proyecto] <texto>
    Claude trabaja en @proyecto: una carpeta aprobada con git
  /commit @proyecto <mensaje> · /push @proyecto
    Los hace Kairo, sin Claude, y solo tras /aprobar
  /ejecutar @proyecto <comando>
    Lo lanza Kairo, sin consola, tras /aprobar en el equipo que lo ejecuta
  /clave-comandos [quitar]: la clave para aprobar desde otro equipo los comandos de este
  /clave-sesion: la clave para aprobar desde otro equipo los cambios de Claude en este
  /salida <id>: la salida de un comando ejecutado en este equipo
  /trabajo [pausar | seguir]
  /ordenes · /aprobar · /rechazar · /cancelar <id> · /confirmar <id>
Permisos de este equipo:
  /carpetas [agregar <ruta> | quitar <n>] · /vault [usar <ruta> | quitar]
  /preferencias [usar <archivo> | quitar] · /historial [n]`

const STATE_TEXT: Record<SyncState, string> = {
  al_dia: 'Al día.',
  sincronizando: 'Sincronizando…',
  sin_conexion: 'Sin conexión. Lo que anotes se envía después.',
  sin_sesion: 'Sin sesión. Usa /entrar.',
  pausado: 'El proyecto de Supabase está pausado.',
  reloj: 'La hora de este equipo está adelantada: corrígela para sincronizar.',
  lleno: 'La nube está llena: lo nuevo se queda en este equipo. Se sigue descargando.',
  error: 'No se pudo sincronizar.',
}

const NO_CLOUD = 'Supabase no está configurado (SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY en .env): Kairo trabaja solo en este equipo.'

const asRecord = (task: Task) => task as unknown as AnyRec

// Un título llegado de otro equipo no debe poder mandar órdenes a la terminal.
const printable = (text: string) => text.replace(/[^\P{Cc}\n]/gu, ' ')

export function createApp(deps: AppDeps) {
  const { store, local, clock, cloud, queue, google = null, morning = null, outbox, sha256, device, now, newId, baseDir = '', simulation } = deps
  const { history, dataFolder, work, sessionKey, board, notifier, planner = null, announce, memory = null } = deps
  let question: Question | null = null
  let signedIn = false
  let background: Promise<unknown> = Promise.resolve()

  const today = () => wallClock(now()).date

  async function loadTasks(): Promise<{ tasks: Task[]; warning: string }> {
    const records = await store.list('task')
    const tasks = records.map((record) => taskSchema.safeParse(record)).flatMap((result) => (result.success ? [result.data] : []))
    const omitted = records.length - tasks.length + (store.damaged?.() ?? 0)
    const some = omitted === 1 ? '1 tarea guardada que no se puede leer' : `${omitted} tareas guardadas que no se pueden leer`
    const warning = omitted > 0 ? `\nAviso: omití ${some}.` : ''
    return { tasks, warning }
  }

  /** Sincroniza sin hacer esperar a quien escribe. */
  function syncLater() {
    if (!cloud || !signedIn) return
    background = (async () => {
      // Si ya había una en curso, puede que este cambio no haya entrado: se repite una vez.
      if ((await cloud.syncNow()) !== 'al_dia') return
      if ((await store.pending(1)).length > 0 || (await outbox.pending()).length > 0) await cloud.syncNow()
    })().catch(() => {})
  }

  /** Con sesión, la pasada del tablero trae antes lo de otros equipos y envía después lo que cambie. */
  const boardCloud = () => (cloud && signedIn ? { before: () => cloud.syncNow(), after: syncLater } : undefined)

  /** La cola, o el motivo por el que no se puede usar. */
  async function remote(): Promise<OrderQueue | string> {
    if (!cloud || !queue) return NO_CLOUD
    if (!signedIn) return 'Necesitas conexión y haber entrado: usa /entrar.'
    await background
    return queue
  }

  const commandKey = createCommandKeyCommands({ local, device })
  const orders = createOrderCommands({
    device,
    local,
    outbox,
    sha256,
    now,
    newId,
    syncLater,
    remote,
  })

  /** Por qué aquí no se trabaja en proyectos; `null` si se puede. */
  function noFlow(): string | null {
    if (device === 'telefono') return 'El teléfono no trabaja en proyectos: pídelo en la PC o la Mac. No anoté nada.'
    if (simulation) return 'Con --ahora no trabajo en proyectos. No anoté nada.'
    if (!cloud || !queue) return NO_CLOUD
    if (!work) return 'Este equipo no ejecuta órdenes ahora (--sin-trabajo). No anoté nada.'
    return signedIn ? null : 'Para trabajar en un proyecto hay que entrar: usa /entrar. No anoté nada.'
  }

  const flow = createFlow({
    local,
    outbox,
    newId,
    syncLater,
    orders,
    remote,
    unavailable: noFlow,
    project: {
      exists: async (name) => dataFolder !== undefined && isApprovedProject({ local, dataFolder }, name),
      hasTests: async (name) => dataFolder !== undefined && hasTestScript({ local, dataFolder }, name),
    },
  })

  function flowReply({ text, ask }: FlowReply): Reply {
    if (ask) question = ask
    return { text }
  }

  const focus = createFocusCommands({ store, local, clock, device, now, newId, syncLater })
  const timer = createTimer({ store, clock, device, now, newId, syncLater })

  const routine = createRoutineCommands({
    store,
    local,
    clock,
    device,
    now,
    sha256,
    baseDir,
    syncLater,
    notifier,
    google,
    morning,
    cloud: cloud && {
      sync: async () => (signedIn ? cloud.syncNow() : 'sin_sesion'),
      claim: async (day) => {
        if (!cloud.claimDay) throw new Error('Sin reclamo')
        return cloud.claimDay(day, device)
      },
    },
  })

  const weather = createWeatherCommands({ local, fetch: morning?.fetch ?? null })

  const access = createAccessCommands({ store, local, history, dataFolder, clock, now, baseDir, syncLater })

  const own = createOwnRoutineCommands({
    local,
    now,
    announce: announce && ((text) => announce(printable(text))),
    waiting: () => question !== null,
    // Cada paso va por el mismo camino que si se escribiera.
    run: async (step) => (step.startsWith('/') ? (await command(step)).text : phrase(step)),
  })

  function ownReply({ text, ask }: { text: string; ask?: OwnRoutineQuestion }): string {
    if (ask) question = ask
    return text
  }

  /** Preguntas cuya respuesta es un secreto. */
  const SECRET: Question['kind'][] = ['clave', 'clave-nueva', 'clave-repetida', 'clave-comando', 'clave-sesion']

  const planDeps = { store, local, device, now }
  const working = () => work?.busy() ?? false
  const proposals = createProposalCommands({ ...planDeps, clock, newId, syncLater, planner, announce, busy: working })

  /** Lo que pasa cada 30 segundos: el enfoque real, los recordatorios y el aviso de reajuste. */
  async function beat(): Promise<string[]> {
    await focus.track()
    await timer.track()
    board?.tick(boardCloud())
    // Con la contraseña a medio escribir no se muestra nada: queda para el tic siguiente.
    if (question && SECRET.includes(question.kind)) return []
    // Antes que los avisos: los de sus órdenes los da el flujo.
    await flow.load()
    const notices = [...(work?.notices(flow.claim) ?? []), ...(board?.notices() ?? []), ...(notifier?.notices() ?? []), ...(await routine.reminders())]
    // Si el plan no se puede comparar, lo demás sale igual.
    const plan = await planNotice(planDeps).catch(() => [])
    // Su pregunta no pisa otra: espera a un tic sin ninguna.
    const next = question ? null : await flow.tick().catch(() => null)
    return [...notices, ...plan, ...(next ? [flowReply(next).text] : [])]
  }

  async function planCommand(argument: string, model: PlannerModel = 'sonnet'): Promise<string> {
    const verb = argument.toLowerCase()
    if (verb !== '' && verb !== 'reajustar' && verb !== 'proponer') return 'Usa /plan, /plan reajustar o /plan proponer.'
    const { tasks, warning } = await loadTasks()
    if (verb === 'proponer') {
      return `${proposed(await proposals.propose(model))}${warning}`
    }
    const text = verb === '' ? await showPlan(tasks, planDeps) : await readjustPlan(tasks, planDeps)
    return `${text}${warning}`
  }

  const notes = createMemoryCommands({
    memory, device, simulated: simulation !== undefined, busy: working,
    announce: announce && ((text) => announce(printable(text))),
  })

  function memoryReply({ text, ask }: { text: string; ask?: MemoryQuestion }): string {
    if (ask) question = ask
    return text
  }

  /** Guarda la pregunta que dejó el planificador. */
  function proposed({ text, ask }: { text: string; ask?: ProposalQuestion }): string {
    if (ask) question = ask
    return text
  }

  async function workCommand(argument: string): Promise<string> {
    if (!work) return 'Este equipo no ejecuta órdenes ahora (teléfono, sin nube, --sin-trabajo o --ahora).'
    const verb = argument.toLowerCase()
    if (verb === 'pausar') await work.pause()
    else if (verb === 'seguir') work.resume()
    else if (verb !== '') return 'Usa /trabajo, /trabajo pausar o /trabajo seguir.'
    return work.status()
  }

  const showSessionKey = (phrase: string) =>
    `Clave de sesión de este equipo: ${phrase}\nCon ella apruebas desde otro equipo los cambios de Claude en este. Solo se muestra aquí y deja de valer al salir de Kairo.`

  function sessionKeyCommand(): string {
    if (device === 'telefono') return 'El teléfono no aplica cambios: la clave de sesión se ve en la PC o la Mac que los hace.'
    if (!sessionKey) return 'Este equipo no ejecuta órdenes ahora (sin nube, --sin-trabajo o --ahora): no tiene clave de sesión.'
    if (!signedIn) return 'La clave de sesión se muestra al entrar, cuando arranca el ejecutor: usa /entrar.'
    return showSessionKey(sessionKey.phrase)
  }

  /** Solo archivos de este equipo: funciona sin internet. */
  function savedOutput(ref: string): string {
    if (ref.length < 4) return 'Escribe cuál: /salida <id>, con al menos 4 caracteres (míralo en /ordenes).'
    const found = dataFolder ? readOutput(dataFolder, ref) : null
    if (found === 'varias') return 'Hay más de una con ese comienzo: escribe más caracteres.'
    if (found === null) {
      return 'No tengo esa salida: solo existe en el equipo que ejecutó la orden, y se guardan las 50 más recientes.'
    }
    return renderOutput(found.text).join('\n')
  }

  /** Adelanta la hora simulada minuto a minuto, con sus tics, para que nada se salte. */
  async function jump(argument: string): Promise<string> {
    if (!simulation) return 'Solo en el modo de prueba: abre Kairo con --ahora.'
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(argument)) return 'Usa /ahora HH:mm.'
    const target = startOfDay(today()) + (Number(argument.slice(0, 2)) * 60 + Number(argument.slice(3))) * 60_000
    if (target <= now().getTime()) return `Solo se avanza: ahora son las ${wallClock(now()).time}.`
    const messages: string[] = []
    while (now().getTime() < target) {
      simulation.advance(Math.min(60_000, target - now().getTime()))
      messages.push(...(await beat()))
    }
    return [...messages, `Hora simulada: ${wallClock(now()).time}.`].join('\n')
  }

  function routineReply({ text, ask }: RoutineReply): Reply {
    if (ask) question = ask
    return { text }
  }

  async function save(task: Task) {
    await store.saveLocal(asRecord(task))
    syncLater()
  }

  async function create(draft: Partial<TaskFields> & { title: string }): Promise<string> {
    let task: Task
    try {
      task = createTask(draft, { id: newId(), createdAt: now().toISOString(), clock })
    } catch {
      return 'No pude crear esa tarea. Revisa el título y la fecha.'
    }
    await save(task)
    const noted = `Anotado: ${describeTask(task)}`
    if (task.fields.estimateMinutes !== null) return noted
    // Ya está guardada: la respuesta solo le añade la duración.
    question = { kind: 'duracion', id: task.id }
    return `${noted}\n¿Cuánto le tomará? (Enter para saltar)`
  }

  async function apply(action: Action, id: string): Promise<string> {
    const task = (await loadTasks()).tasks.find((each) => each.id === id)
    if (!task || !isOpen(task)) return 'Esa tarea ya no está pendiente.'
    if (typeof action !== 'string') {
      if ('duracion' in action) return setDuration(task, action.duracion)
      if ('dividir' in action) return proposed(await proposals.divide(id, action.dividir))
      return 'posponer' in action ? snooze(task, action.posponer) : remindEarly(task, action.avisar)
    }
    if (action === 'empezar') return timer.start(task)
    if (action === 'archivar') {
      await save(editTask(task, { status: 'archivada' }, clock))
      return `Archivada: ${task.fields.title}${task.fields.repeat ? '\nYa no se repetirá.' : ''}`
    }
    const done = completeTask(task, clock, now().toISOString())
    // Primero la siguiente: si se corta, repetir no pierde la serie ni la duplica.
    const following = await addFollowing(done)
    await save(done)
    const next = following ? `\nLa próxima: ${describeTask(following)}` : ''
    return `Hecha: ${task.fields.title}${await spentLine(task)}${next}`
  }

  /** Solo si hay tiempo medido. */
  async function spentLine({ id, fields }: Task): Promise<string> {
    const ms = await timer.total(id)
    if (ms === 0) return ''
    const estimate = fields.estimateMinutes ? ` (estimaba ${durationText(fields.estimateMinutes)})` : ''
    return `\nTardó ${elapsedText(ms)}${estimate}`
  }

  async function setDuration(task: Task, minutes: number): Promise<string> {
    const next = editTask(task, { estimateMinutes: minutes }, clock)
    await save(next)
    return `Duración anotada: ${describeTask(next)}`
  }

  /** La siguiente de una que se repite. Si ya existía (se reabrió), no se toca y solo se muestra abierta. */
  async function addFollowing(done: Task): Promise<Task | null> {
    const following = nextOccurrence(done)
    if (!following) return null
    const stored = (await store.list('task')).find((each) => each.id === following.id)
    if (stored) {
      const known = taskSchema.safeParse(stored).data
      return known && isOpen(known) ? known : null
    }
    await store.saveLocal(asRecord(following))
    return following
  }

  async function choose(action: Action, query: string): Promise<string> {
    const { tasks, warning } = await loadTasks()
    const matches = findTasks(tasks, query)
    if (matches.length === 0) return `No encontré ninguna tarea con «${query}».${warning}`
    return pick(action, matches, warning)
  }

  /** Con una sola, actúa; con varias, pregunta cuál. */
  async function pick(action: Action, matches: Task[], warning: string): Promise<string> {
    const [first] = matches
    if (first && matches.length === 1) return `${await apply(action, first.id)}${warning}`
    question = { kind: 'cual', action, ids: matches.map((task) => task.id) }
    const options = matches.map((task, index) => `  ${index + 1}. ${describeTask(task)}`).join('\n')
    return `${whichQuestion(action)} Escribe el número.\n${options}${warning}`
  }

  /** La fecha de la tarea no se toca: solo cuándo vuelve a avisar. */
  async function snooze(task: Task, delay: Delay): Promise<string> {
    const moment = now()
    const [hours = 0, minutes = 0] = (task.fields.dueTime ?? wallClock(moment).time).split(':').map(Number)
    const until = new Date(
      delay === 'manana'
        ? startOfDay(addDays(today(), 1)) + (hours * 60 + minutes) * 60_000
        : moment.getTime() + delay.minutes * 60_000,
    )
    await save(editTask(task, { snoozedUntil: until.toISOString() }, clock))
    const { date, time } = wallClock(until)
    const tomorrow = date !== today()
    const unchanged = tomorrow ? '\nLa fecha de la tarea no cambia.' : ''
    return `Te aviso de nuevo ${tomorrow ? 'mañana ' : ''}a las ${time}: ${task.fields.title}${unchanged}`
  }

  async function remindEarly(task: Task, minutes: number): Promise<string> {
    const { title, dueOn, dueTime, snoozedUntil } = task.fields
    const due = dueInstant(task.fields)
    if (due === null) return `«${title}» no tiene hora: no puedo avisarte antes.`
    await save(editTask(task, { remindBefore: minutes }, clock))
    const early = due - minutes * 60_000
    let note = ''
    if (due <= now().getTime()) note = '\nEsa hora ya pasó.'
    else if (early <= now().getTime()) note = `\nLa hora del aviso anticipado ya pasó: queda el de las ${dueTime}.`
    else if (snoozedUntil && early <= Date.parse(snoozedUntil)) note = '\nEse aviso no saldrá: la pospusiste para después.'
    return `Te aviso ${minutes} min antes: ${title} (${dueOn} ${dueTime})${note}`
  }

  /** Sin nombrar la tarea, se pospone lo último que se recordó. */
  async function postpone({ delay, query, bare }: Extract<Command, { kind: 'posponer' }>, line: string): Promise<string> {
    if (query !== '') return choose({ posponer: delay }, query)
    const { tasks, warning } = await loadTasks()
    const recent = routine.reminded().flatMap((id) => tasks.find((task) => task.id === id && isOpen(task)) ?? [])
    if (recent.length > 0) return pick({ posponer: delay }, recent, warning)
    if (bare) return unknown(line)
    return 'No hay un recordatorio reciente. Dime cuál, por ejemplo: pospón pagar la luz 10 minutos'
  }

  function unknown(line: string): string {
    if (line.length > 200) return 'Es demasiado largo para una tarea (máximo 200 caracteres).'
    question = { kind: 'guardar', title: line }
    return 'No entendí. ¿Lo guardo como tarea? (s/n)'
  }

  async function list(scope: 'hoy' | 'todas'): Promise<string> {
    const { tasks, warning } = await loadTasks()
    const day = today()
    const order = await planOrder(planDeps)
    let chosen: Task[]
    if (scope === 'hoy') {
      chosen = rankTasks(tasks, device, day, order).filter(
        ({ fields }) => (fields.dueOn !== null && fields.dueOn <= day) || fields.topOn === day,
      )
    } else {
      // El mismo orden que «¿qué sigue?», incluyendo lo asignado a otros equipos.
      const anyone = tasks.map((task) => ({ ...task, fields: { ...task.fields, assignee: 'cualquiera' as const } }))
      const byId = new Map(tasks.map((task) => [task.id, task]))
      chosen = rankTasks(anyone, device, day, order).flatMap((task) => byId.get(task.id) ?? [])
    }
    if (chosen.length === 0) return `${scope === 'hoy' ? 'Nada para hoy.' : 'No hay tareas pendientes.'}${warning}`
    return `${chosen.map((task) => `- ${describeTask(task)}`).join('\n')}${warning}`
  }

  async function status(): Promise<string> {
    const pending = (await store.pending(Number.MAX_SAFE_INTEGER)).length
    const { remote, local } = await store.aside()
    const session = !cloud ? 'solo en este equipo' : signedIn ? STATE_TEXT[cloud.state()] : STATE_TEXT.sin_sesion
    const aside = remote.length + local.length
    const unsent = (await outbox.pending()).length
    return [
      `Equipo: ${device}`,
      `Sincronización: ${session}`,
      `Pendientes de enviar: ${pending}`,
      ...(board ? [board.status()] : []),
      ...(unsent > 0 ? [`Órdenes por enviar: ${unsent}`] : []),
      ...(aside > 0 ? [`Apartados: ${aside} (no se pudieron leer o enviar)`] : []),
    ].join('\n')
  }

  function ordersReply({ text, ask, hidden }: OrderReply): Reply {
    if (ask) question = ask
    return { text, hidden }
  }

  function commandKeyReply({ text, ask, hidden }: CommandKeyReply): Reply {
    if (ask) question = ask
    return { text, hidden }
  }

  function accessReply({ text, ask }: AccessReply): Reply {
    if (ask) question = ask
    return { text }
  }

  async function command(line: string): Promise<Reply> {
    const [name = '', ...rest] = line.split(/\s+/)
    const argument = rest.join(' ')
    switch (name.toLowerCase()) {
      case '/salir':
        return { text: 'Hasta luego.', exit: true }
      case '/ayuda':
        return { text: HELP }
      case '/entrar':
        if (!cloud) return { text: NO_CLOUD }
        question = { kind: 'correo' }
        return { text: 'Correo:' }
      case '/sync':
        if (!cloud) return { text: NO_CLOUD }
        if (!signedIn) return { text: 'Primero usa /entrar.' }
        await background
        return { text: STATE_TEXT[await cloud.syncNow()] }
      case '/estado':
        return { text: await status() }
      case '/lista':
        return { text: await list('todas') }
      case '/archivar':
        return { text: argument ? await choose('archivar', argument) : 'Escribe qué archivar: /archivar <texto>' }
      case '/horario':
        return { text: await focus.schedule(argument) }
      case '/enfoque':
        return { text: await focus.focus(argument) }
      case '/iniciar-dia':
        return routineReply(await routine.start())
      case '/prioridades':
        return routineReply(await routine.priorities())
      case '/plan':
        return { text: await planCommand(argument) }
      case '/cierre':
        return routineReply(await routine.closing())
      case '/sugerencias':
        // Sin partir por espacios: la ruta puede llevarlos.
        return { text: await routine.suggestions(line.slice(name.length).trim()) }
      case '/clima':
        return { text: await weather.run(line.slice(name.length).trim()) }
      case '/rutinas':
        return { text: await own.command(argument) }
      case '/carpetas':
        return accessReply(await access.folders(line.slice(name.length).trim()))
      case '/vault':
        return accessReply(await access.vault(line.slice(name.length).trim()))
      case '/preferencias':
        return accessReply(await access.preferences(line.slice(name.length).trim()))
      case '/historial':
        return { text: access.history(argument) }
      case '/ahora':
        return { text: await jump(argument) }
      case '/trabajo':
        return { text: await workCommand(argument) }
      case '/pedir':
        // Sin partir por espacios: el pedido se guarda como se escribió.
        return ordersReply(await orders.create(line.slice(name.length).trim()))
      case '/commit':
        // El mensaje, tal como se escribió.
        return ordersReply(await orders.commit(line.slice(name.length).trim()))
      case '/push':
        return ordersReply(await orders.push(line.slice(name.length).trim()))
      case '/ejecutar':
        // Las comillas y los espacios, tal como se escribieron.
        return ordersReply(await orders.execute(line.slice(name.length).trim()))
      case '/clave-comandos':
        return commandKeyReply(await commandKey.run(argument))
      case '/clave-sesion':
        return { text: sessionKeyCommand() }
      case '/salida':
        return { text: savedOutput(argument) }
      case '/ordenes':
        return ordersReply(await orders.list())
      case '/aprobar':
        return ordersReply(await orders.approve(argument))
      case '/rechazar':
        flow.refresh()
        return ordersReply(await orders.reject(argument))
      case '/cancelar':
        flow.refresh()
        return ordersReply(await orders.cancel(argument))
      case '/confirmar':
        flow.refresh()
        return ordersReply(await orders.confirm(argument))
      default:
        return { text: `No conozco ese comando. Escribe /ayuda.` }
    }
  }

  /** Las frases fijas: lo mismo que su comando. */
  async function fixed(action: RoutineAction): Promise<string> {
    switch (action) {
      case 'saludo':
        return routineReply(await routine.start()).text
      case 'cierre':
        return routineReply(await routine.closing()).text
      case 'prioridades':
        return routineReply(await routine.priorities()).text
      case 'sugerencias':
        return routine.suggestions('')
      case 'clima':
        return weather.run('')
    }
  }

  async function phrase(line: string): Promise<string> {
    const remembered = readMemoryPhrase(line)
    if (remembered) return memoryReply(await notes.say(remembered))
    const managed = await own.say(line)
    if (managed) return ownReply(managed)
    // «en <proyecto>, …» solo es del flujo si la carpeta está aprobada; si no, sigue como siempre.
    const flowed = await flow.say(line)
    if (flowed) return flowReply(flowed).text
    const parsed = parseCommand(line, now())
    switch (parsed.kind) {
      case 'crear':
        return create(parsed.draft)
      case 'siguiente': {
        const { tasks, warning } = await loadTasks()
        const next = nextTask(tasks, device, today(), await planOrder(planDeps))
        return `${next ? `Sigue: ${describeTask(next)}` : 'No hay nada pendiente.'}${warning}`
      }
      case 'listar':
        return list(parsed.scope)
      case 'completar':
        return choose('completar', parsed.query)
      case 'duracion':
        return choose({ duracion: parsed.minutes }, parsed.query)
      case 'empezar':
        return choose('empezar', parsed.query)
      case 'parar':
        return timer.stop(parsed.query)
      case 'llevo':
        return timer.status()
      case 'enfoque':
        return focus.act(parsed.action)
      case 'permiso':
        return focus.permit(parsed)
      case 'avisar':
        if (parsed.query === '') {
          return `Di de cuál, por ejemplo: avísame ${parsed.minutes} minutos antes de pagar la luz`
        }
        return choose({ avisar: parsed.minutes }, parsed.query)
      case 'posponer':
        return postpone(parsed, line)
      case 'planificar': {
        const argument = { repartir: '', reajustar: 'reajustar', proponer: 'proponer' }[parsed.action]
        return planCommand(argument, parsed.opus ? 'opus' : 'sonnet')
      }
      case 'dividir':
        // Antes de preguntar cuál: sin Claude no hay nada que dividir.
        return proposals.unavailable() ?? choose({ dividir: parsed.opus ? 'opus' : 'sonnet' }, parsed.query)
      case 'rutina':
        return fixed(parsed.action)
      case 'desconocido': {
        // Una pregunta no ejecuta nada.
        const found = /[¿?]/.test(line) ? null : await own.find(line)
        if (found && 'steps' in found) return own.start(found)
        const asked = unknown(line)
        return found ? `${found.warning}\n${asked}` : asked
      }
    }
  }

  /** `null` si la línea no contesta la pregunta y debe tratarse como una orden nueva. */
  async function answer(pending: Question, raw: string): Promise<Reply | null> {
    const line = raw.trim()
    // La contraseña se usa tal cual, aunque empiece con «/» o tenga espacios.
    if (pending.kind === 'clave') {
      const failure = await cloud?.signIn(pending.email, raw)
      signedIn = failure === null
      if (!cloud || !signedIn) {
        await work?.stop()
        return { text: failure ?? NO_CLOUD }
      }
      const state = await cloud.syncNow()
      work?.start()
      flow.refresh()
      const key = sessionKey ? `\n${showSessionKey(sessionKey.phrase)}` : ''
      return { text: `Entraste. ${STATE_TEXT[state]}${key}` }
    }
    // Las claves de comandos, igual: tal cual se escribieron.
    if (pending.kind === 'clave-nueva' || pending.kind === 'clave-repetida') {
      return commandKeyReply(await commandKey.answer(pending, raw))
    }
    if (pending.kind === 'clave-comando' || pending.kind === 'clave-sesion') {
      return ordersReply(await orders.answerKey(pending, raw))
    }
    if (line.startsWith('/')) return null
    switch (pending.kind) {
      case 'correo':
        question = { kind: 'clave', email: line }
        return { text: 'Contraseña:', hidden: true }
      case 'cual': {
        if (!/^\d+$/.test(line)) return null
        const id = pending.ids[Number(line) - 1]
        if (id !== undefined) return { text: await apply(pending.action, id) }
        question = pending
        return { text: `Escribe un número del 1 al ${pending.ids.length}.` }
      }
      case 'carpeta':
      case 'vault':
      case 'preferencias':
        return accessReply(await access.answer(pending, line))
      case 'flujo': {
        const reply = await flow.answer(pending, line)
        return reply && flowReply(reply)
      }
      case 'aprobar':
        // La que mostró el flujo no se traga otras líneas: siguen su camino y la aprobación queda pendiente.
        if (pending.flow && !/^(sí|si|no)[.!]?$/i.test(line.normalize('NFC'))) return null
        return ordersReply(await orders.answer(pending, line))
      case 'reintentar':
        return ordersReply(await orders.answer(pending, line))
      case 'empezar':
      case 'manana': {
        const text = await routine.answer(pending, line)
        return text === null ? null : { text }
      }
      case 'propuesta':
      case 'opus': {
        const reply = await proposals.answer(pending, line)
        return reply && { text: proposed(reply) }
      }
      case 'rutina-guardar': {
        const text = await own.answer(pending, line)
        return text === null ? null : { text }
      }
      case 'memoria-guardar': {
        const reply = await notes.answer(pending, line)
        return reply && { text: memoryReply(reply) }
      }
      case 'guardar':
        if (/^(s|si|sí)$/i.test(line)) return { text: await create({ title: pending.title }) }
        return /^(n|no)$/i.test(line) ? { text: 'No lo guardé.' } : null
      case 'duracion': {
        if (line === '') return { text: '' }
        if (/^(n|no|no s[eé])[.!]?$/i.test(line)) return { text: 'De acuerdo, sin duración.' }
        const minutes = readDuration(line)
        return minutes === null ? null : { text: await apply({ duracion: minutes }, pending.id) }
      }
    }
  }

  /** Una línea nueva: comando o frase. */
  async function order(raw: string): Promise<Reply> {
    const line = raw.trim()
    if (line === '') return { text: '' }
    return line.startsWith('/') ? command(line) : { text: await phrase(line) }
  }

  async function respond(raw: string): Promise<Reply> {
    const pending = question
    question = null
    // Con una rutina a medias: «deja la rutina» la corta, aunque haya una pregunta.
    if (own.running() && readRoutineRequest(raw)?.kind === 'dejar') return { text: own.leave() }
    if (pending) {
      let reply: Reply | null
      try {
        reply = await answer(pending, raw)
      } catch (error) {
        own.forget()
        throw error
      }
      if (reply) return { ...reply, text: await own.resume(reply.text) }
    }
    // La línea no contestó: la rutina a medias se deja.
    const left = own.running() ? own.leave() : ''
    const reply = await order(raw)
    return left ? { ...reply, text: `${left}\n${reply.text}` } : reply
  }

  // Órdenes y tics de uno en uno.
  let queued: Promise<void> = Promise.resolve()
  let busy = 0

  async function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const previous = queued
    let release = () => {}
    queued = new Promise((resolve) => (release = resolve))
    busy += 1
    await previous
    try {
      return await work()
    } finally {
      busy -= 1
      release()
    }
  }

  return {
    handle: (raw: string): Promise<Reply> =>
      exclusive(async () => {
        // Antes y después: lo que la orden cambie no afecta al enfoque ya pasado.
        await focus.track()
        await timer.track()
        const reply = await respond(raw)
        await focus.track()
        await timer.track()
        return { ...reply, text: printable(reply.text) }
      }),
    /** El temporizador: devuelve lo que haya que mostrar. Con algo en curso, no hace nada. */
    tick: async (): Promise<string> => (busy > 0 ? '' : exclusive(async () => printable((await beat()).join('\n')))),
    /** Cierra el enfoque abierto y espera la sincronización que esté en curso. */
    async close(): Promise<void> {
      // Antes de cerrar la sesión y el almacén.
      await work?.stop()
      await board?.stop()
      await exclusive(async () => {
        await focus.finish()
        await timer.finish()
      })
      await background
    },
  }
}
