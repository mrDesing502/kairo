import {
  completeTask,
  createTask,
  editTask,
  findTasks,
  nextTask,
  parseCommand,
  rankTasks,
  taskSchema,
  type AnyRec,
  type Clock,
  type Device,
  type OrderQueue,
  type Outbox,
  type Store,
  type SyncState,
  type Task,
  type TaskFields,
} from '@kairo/core'
import { createFocusCommands } from './focus.js'
import { createOrderCommands, type OrderQuestion } from './orders.js'

export type Cloud = {
  /** `null` si entró; si no, el motivo para mostrar. */
  signIn(email: string, password: string): Promise<string | null>
  syncNow(): Promise<SyncState>
  state(): SyncState
}

export type AppDeps = {
  store: Store & { damaged?(): number }
  clock: Clock
  cloud: Cloud | null
  queue: OrderQueue | null
  outbox: Outbox
  sha256: (text: string) => string
  device: Device
  now: () => Date
  newId: () => string
}

/** `hidden`: la siguiente línea no debe verse al escribirla. */
export type Reply = { text: string; hidden?: boolean; exit?: boolean }

type Action = 'completar' | 'archivar'

/** La pregunta que espera respuesta. */
type Question =
  | { kind: 'correo' }
  | { kind: 'clave'; email: string }
  | { kind: 'cual'; action: Action; ids: string[] }
  | { kind: 'guardar'; title: string }
  | OrderQuestion

const HELP = `Escribe lo que necesites, por ejemplo:
  anota pagar la luz mañana
  qué sigue · qué tengo para hoy · mis tareas
  ya terminé pagar la luz
  pausa el enfoque · termina el enfoque · reanuda el enfoque · día libre
  dame 5 minutos · necesito YouTube para <motivo>
Comandos: /entrar /sync /estado /lista /archivar <texto> /ayuda /salir
Horario: /horario [25/5|50/10] · /enfoque [aceptar]
Órdenes para que trabajen tus computadoras:
  /pedir [correo:|documento:|evento:] [@proyecto] <texto>
  /ordenes · /aprobar · /rechazar · /cancelar <id> · /confirmar <id>`

const STATE_TEXT: Record<SyncState, string> = {
  al_dia: 'Al día.',
  sincronizando: 'Sincronizando…',
  sin_conexion: 'Sin conexión. Lo que anotes se envía después.',
  sin_sesion: 'Sin sesión. Usa /entrar.',
  pausado: 'El proyecto de Supabase está pausado.',
  error: 'No se pudo sincronizar.',
}

const NO_CLOUD = 'Supabase no está configurado (SUPABASE_URL y SUPABASE_PUBLISHABLE_KEY en .env): Kairo trabaja solo en este equipo.'

/** Día en Guatemala, como `YYYY-MM-DD`. */
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guatemala' })

const asRecord = (task: Task) => task as unknown as AnyRec

function describeTask({ fields }: Task): string {
  const due = fields.dueOn ? ` · ${fields.dueOn}${fields.dueTime ? ` ${fields.dueTime}` : ''}` : ''
  const who = fields.assignee === 'cualquiera' ? '' : ` · ${fields.assignee}`
  return `${fields.title}${due}${who}`
}

export function createApp({ store, clock, cloud, queue, outbox, sha256, device, now, newId }: AppDeps) {
  let question: Question | null = null
  let signedIn = false
  let background: Promise<unknown> = Promise.resolve()

  const today = () => dayFormat.format(now())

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

  const orders = createOrderCommands({
    outbox,
    sha256,
    now,
    newId,
    syncLater,
    async remote() {
      if (!cloud || !queue) return NO_CLOUD
      if (!signedIn) return 'Necesitas conexión y haber entrado: usa /entrar.'
      await background
      return queue
    },
  })

  const focus = createFocusCommands({ store, clock, device, now, newId, syncLater })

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
    return `Anotado: ${describeTask(task)}`
  }

  async function apply(action: Action, id: string): Promise<string> {
    const task = (await loadTasks()).tasks.find((each) => each.id === id)
    if (!task || task.fields.status === 'hecha' || task.fields.status === 'archivada') return 'Esa tarea ya no está pendiente.'
    await save(
      action === 'completar'
        ? completeTask(task, clock, now().toISOString())
        : editTask(task, { status: 'archivada' }, clock),
    )
    return `${action === 'completar' ? 'Hecha' : 'Archivada'}: ${task.fields.title}`
  }

  async function choose(action: Action, query: string): Promise<string> {
    const { tasks, warning } = await loadTasks()
    const matches = findTasks(tasks, query)
    const [first] = matches
    if (!first) return `No encontré ninguna tarea con «${query}».${warning}`
    if (matches.length === 1) return `${await apply(action, first.id)}${warning}`
    question = { kind: 'cual', action, ids: matches.map((task) => task.id) }
    const options = matches.map((task, index) => `  ${index + 1}. ${describeTask(task)}`).join('\n')
    return `¿Cuál quieres ${action}? Escribe el número.\n${options}${warning}`
  }

  async function list(scope: 'hoy' | 'todas'): Promise<string> {
    const { tasks, warning } = await loadTasks()
    const day = today()
    let chosen: Task[]
    if (scope === 'hoy') {
      chosen = rankTasks(tasks, device, day).filter(
        ({ fields }) => (fields.dueOn !== null && fields.dueOn <= day) || fields.topOn === day,
      )
    } else {
      // El mismo orden que «¿qué sigue?», incluyendo lo asignado a otros equipos.
      const anyone = tasks.map((task) => ({ ...task, fields: { ...task.fields, assignee: 'cualquiera' as const } }))
      const byId = new Map(tasks.map((task) => [task.id, task]))
      chosen = rankTasks(anyone, device, day).flatMap((task) => byId.get(task.id) ?? [])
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
      ...(unsent > 0 ? [`Órdenes por enviar: ${unsent}`] : []),
      ...(aside > 0 ? [`Apartados: ${aside} (no se pudieron leer o enviar)`] : []),
    ].join('\n')
  }

  function ordersReply({ text, ask }: { text: string; ask?: OrderQuestion }): Reply {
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
      case '/pedir':
        // Sin partir por espacios: el pedido se guarda como se escribió.
        return ordersReply(await orders.create(line.slice(name.length).trim()))
      case '/ordenes':
        return ordersReply(await orders.list())
      case '/aprobar':
        return ordersReply(await orders.approve(argument))
      case '/rechazar':
        return ordersReply(await orders.reject(argument))
      case '/cancelar':
        return ordersReply(await orders.cancel(argument))
      case '/confirmar':
        return ordersReply(await orders.confirm(argument))
      default:
        return { text: `No conozco ese comando. Escribe /ayuda.` }
    }
  }

  async function phrase(line: string): Promise<string> {
    const parsed = parseCommand(line, now())
    switch (parsed.kind) {
      case 'crear':
        return create(parsed.draft)
      case 'siguiente': {
        const { tasks, warning } = await loadTasks()
        const next = nextTask(tasks, device, today())
        return `${next ? `Sigue: ${describeTask(next)}` : 'No hay nada pendiente.'}${warning}`
      }
      case 'listar':
        return list(parsed.scope)
      case 'completar':
        return choose('completar', parsed.query)
      case 'enfoque':
        return focus.act(parsed.action)
      case 'permiso':
        return focus.permit(parsed)
      case 'desconocido':
        if (line.length > 200) return 'Es demasiado largo para una tarea (máximo 200 caracteres).'
        question = { kind: 'guardar', title: line }
        return 'No entendí. ¿Lo guardo como tarea? (s/n)'
    }
  }

  /** `null` si la línea no contesta la pregunta y debe tratarse como una orden nueva. */
  async function answer(pending: Question, raw: string): Promise<Reply | null> {
    const line = raw.trim()
    // La contraseña se usa tal cual, aunque empiece con «/» o tenga espacios.
    if (pending.kind === 'clave') {
      const failure = await cloud?.signIn(pending.email, raw)
      signedIn = failure === null
      if (!cloud || !signedIn) return { text: failure ?? NO_CLOUD }
      return { text: `Entraste. ${STATE_TEXT[await cloud.syncNow()]}` }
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
      case 'aprobar':
      case 'reintentar':
        return ordersReply(await orders.answer(pending, line))
      case 'guardar':
        if (/^(s|si|sí)$/i.test(line)) return { text: await create({ title: pending.title }) }
        return /^(n|no)$/i.test(line) ? { text: 'No lo guardé.' } : null
    }
  }

  async function respond(raw: string): Promise<Reply> {
    const pending = question
    question = null
    if (pending) {
      const reply = await answer(pending, raw)
      if (reply) return reply
    }
    const line = raw.trim()
    if (line === '') return { text: '' }
    return line.startsWith('/') ? command(line) : { text: await phrase(line) }
  }

  return {
    async handle(raw: string): Promise<Reply> {
      const reply = await respond(raw)
      // Un título llegado de otro equipo no debe poder mandar órdenes a la terminal.
      return { ...reply, text: reply.text.replace(/[^\P{Cc}\n]/gu, ' ') }
    },
    /** Espera la sincronización que esté en curso. */
    async close(): Promise<void> {
      await background
    },
  }
}
