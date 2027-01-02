import {
  createOrder,
  ORDER_TYPES,
  parseWorkRequest,
  payloadHash,
  QueueError,
  RemoteError,
  wallClock,
  type Approval,
  type Device,
  type NewOrder,
  type Order,
  type OrderQueue,
  type OrderType,
  type Outbox,
  type WorkRequest,
} from '@kairo/core'
import {
  APPLY_ACTION, COMMAND_ACTION, commandProof, COMMIT_ACTION, deriveCommandKey, deriveSessionKey, forgetYes,
  MIN_COMMAND_KEY, PUSH_ACTION, rememberRequest, rememberYes, sessionPhraseProblem, sessionProof, setRequestUsed, type LocalState,
} from '@kairo/agent'
import { oneLine, quoted, render, renderChanges, renderCommand, renderCommandSummary, renderCommit, renderPush, renderTotals, visible, wrap } from './show.js'

/** Preguntas que esperan un «sí». */
/** `hash`: la firma de lo que se mostró. */
export type OrderQuestion =
  /** `flow`: la mostró el flujo de trabajo, y solo la contestan «sí» o «no». */
  | { kind: 'aprobar'; approvalId: string; hash: string; flow?: true }
  | { kind: 'reintentar'; orderId: string }
  | KeyNeeded

/** Un comando o un cambio que corre en otro equipo: falta su clave para aprobarlo. */
export type KeyNeeded = { kind: 'clave-comando' | 'clave-sesion'; approvalId: string; hash: string }

/** `hidden`: la siguiente línea no debe verse al escribirla. */
/** `offline`: falló la nube y se puede reintentar. */
export type OrderReply = { text: string; ask?: OrderQuestion; hidden?: boolean; offline?: boolean }

type Deps = {
  /** Este equipo. */
  device: Device
  local: LocalState
  outbox: Outbox
  sha256: (text: string) => string
  now: () => Date
  newId: () => string
  syncLater: () => void
  /** La cola remota, o el motivo por el que no se puede usar. */
  remote: () => Promise<OrderQueue | string>
}

const USAGE = 'Escribe qué pedir: /pedir [correo:|documento:|evento:] [@proyecto] <texto>'
const COMMIT_USAGE = 'Escribe: /commit @proyecto <mensaje>'
const PUSH_USAGE = 'Escribe: /push @proyecto (sin nada más; sube la rama actual)'
const COMMAND_USAGE = 'Escribe: /ejecutar @proyecto <comando>'
type Invalid = Extract<WorkRequest, { kind: 'invalido' }>['reason']
/** Por qué no se admite un comando; lo demás es la forma de escribirlo. */
const COMMAND_ERRORS: Partial<Record<Invalid, string>> = {
  comillas_sin_cerrar: 'Hay comillas sin cerrar en el comando.',
  salto_de_linea: 'El comando va en una sola línea, sin salto de línea.',
  comando_no_guardable: 'El comando tiene caracteres que no se pueden guardar.',
  operador_de_consola:
    'No hay consola: no hay tuberías ni encadenado (| & ; < > `). Pide un comando cada vez o pon ese carácter entre comillas.',
}
/** Por qué un pedido de `/commit`, `/push` o `/ejecutar` no vale; `null` si vale. */
export function requestProblem(request: string): string | null {
  const parsed = parseWorkRequest(request)
  if (parsed.kind !== 'invalido') return null
  if (request.startsWith('/commit')) return COMMIT_USAGE
  return COMMAND_ERRORS[parsed.reason] || COMMAND_USAGE
}
/** La vista propia de cada acción. Si el contenido no tiene su forma exacta, se muestra entero con `render`. */
const VIEWS = new Map([[APPLY_ACTION, renderChanges], [COMMIT_ACTION, renderCommit], [PUSH_ACTION, renderPush], [COMMAND_ACTION, renderCommand]])
/** Las que llevan diff: junto a la pregunta se repiten sus totales. */
const WITH_DIFF: string[] = [APPLY_ACTION, COMMIT_ACTION]

/**
 * Las que el ejecutor solo hace con un «sí» dado en su equipo o con una prueba de su clave. `check` dice por qué lo
 * escrito no puede ser la clave, sin gastar nada; `prove` hace la prueba. Lo escrito no sale de aquí.
 */
const KEYED = new Map([
  [
    COMMAND_ACTION,
    {
      kind: 'clave-comando' as const,
      warning: (device: string) => [`Este comando corre en ${device}: tras el «sí» te pediré la clave de comandos.`],
      prompt: 'Clave de comandos (vacía para no aprobar):',
      check: (typed: string) =>
        [...typed.normalize('NFC')].length < MIN_COMMAND_KEY ? `La clave tiene al menos ${MIN_COMMAND_KEY} caracteres.` : null,
      prove: async (typed: string, approval: Parameters<typeof commandProof>[1]) =>
        commandProof(await deriveCommandKey(typed), approval),
      sent: 'Si la clave no es la de ese equipo, no se ejecutará.',
    },
  ],
  [
    APPLY_ACTION,
    {
      kind: 'clave-sesion' as const,
      // En dos líneas para que el ajuste no parta las palabras.
      warning: (device: string) => [`Este cambio se aplica en ${device}.`, 'Tras el «sí» te pediré la clave de sesión de ese equipo.'],
      prompt: 'Clave de sesión del equipo que hizo el cambio (vacía para no aprobar):',
      check: (typed: string) => {
        const problem = sessionPhraseProblem(typed)
        if (problem === 'cantidad') return 'La clave de sesión son 5 palabras, como las muestra ese equipo.'
        return problem && 'Alguna palabra no es de la clave de sesión: mírala en la pantalla de ese equipo.'
      },
      prove: async (typed: string, approval: Parameters<typeof sessionProof>[1]) => {
        const key = await deriveSessionKey(typed)
        if (!key) throw new Error('No son 5 palabras')
        return sessionProof(key, approval)
      },
      sent: 'Si la clave no es la de la sesión abierta en ese equipo, no se aplicará.',
    },
  ],
])
const MIN_REF = 4
const FINISHED = ['hecha', 'fallida', 'cancelada']

const short = (id: string) => id.slice(0, 8)

function parseRequest(argument: string): { type: OrderType; project: string | null; request: string } {
  let request = argument
  let type: OrderType = 'trabajo'
  const prefix = /^([a-z]+):\s*/i.exec(request)
  const named = ORDER_TYPES.find((each) => each === prefix?.[1]?.toLowerCase())
  if (prefix && named) {
    type = named
    request = request.slice(prefix[0].length)
  }
  const project = /^@(\S+)\s+/.exec(request)
  if (project) request = request.slice(project[0].length)
  return { type, project: project?.[1] ?? null, request }
}

const describeOrder = (order: Pick<NewOrder, 'id' | 'type' | 'request' | 'project'>) =>
  `${short(order.id)} · ${order.type}${order.project ? ` · ${oneLine(order.project, 40)}` : ''} · ${oneLine(order.request, 80)}`

function explain(error: unknown): string {
  if (!(error instanceof RemoteError)) throw error
  if (error.reason === 'sin_conexion') {
    return 'Sin conexión: esto necesita internet. Revisa /ordenes al reconectar.'
  }
  if (error.reason === 'sin_sesion') return 'La sesión venció. Usa /entrar.'
  if (error.reason === 'pausado') return 'El proyecto de Supabase está pausado.'
  if (error instanceof QueueError && error.rejection) return `No se pudo: ${oneLine(error.message, 200)}`
  return 'No se pudo completar en la nube.'
}

/** El elemento cuyo identificador empieza por `ref`, o el motivo por el que no hay uno solo. */
function pick<T>(items: T[], ref: string, idsOf: (item: T) => string[], what: string): T | string {
  const prefix = ref.toLowerCase()
  if (prefix.length < MIN_REF) return `Escribe al menos ${MIN_REF} caracteres del identificador (míralo en /ordenes).`
  const [first, ...others] = items.filter((item) => idsOf(item).some((id) => id.toLowerCase().startsWith(prefix)))
  if (first === undefined) return `No encontré ${what} que empiece por «${oneLine(ref, 40)}».`
  return others.length > 0 ? 'Hay más de una con ese comienzo: escribe más caracteres.' : first
}

export function createOrderCommands({ device, local, outbox, sha256, now, newId, syncLater, remote }: Deps) {
  /** Hace algo en la nube, explicando por qué no se puede. */
  async function online(work: (queue: OrderQueue) => Promise<OrderReply>): Promise<OrderReply> {
    const queue = await remote()
    if (typeof queue === 'string') return { text: queue }
    try {
      return await work(queue)
    } catch (error) {
      return { text: explain(error), offline: true }
    }
  }

  /** La aprobación pendiente que se nombró; sin nombre, la única que haya. */
  async function pendingApproval(queue: OrderQueue, ref: string, command: string): Promise<Approval | string> {
    const approvals = await queue.approvals()
    if (ref) return pick(approvals, ref, (each) => [each.id, each.orderId], 'una aprobación pendiente')
    const [first, ...others] = approvals
    if (!first) return 'No hay aprobaciones pendientes.'
    if (others.length === 0) return first
    const options = approvals.map((each) => `  ${short(each.orderId)} · ${oneLine(each.action, 80)}`)
    return `Hay varias pendientes. Escribe ${command} <id>:\n${options.join('\n')}`
  }

  async function withOrder(
    ref: string,
    command: string,
    work: (queue: OrderQueue, order: Order) => Promise<OrderReply>,
  ): Promise<OrderReply> {
    return online(async (queue) => {
      if (!ref) return { text: `Escribe cuál: ${command} <id> (míralo en /ordenes).` }
      const order = pick(await queue.orders(), ref, (each) => [each.id], 'una orden')
      return typeof order === 'string' ? { text: order } : work(queue, order)
    })
  }

  const cloudLine = (order: Order) => {
    const waits = order.status === 'en_cola' && order.notBefore ? new Date(order.notBefore) : null
    return [
      `  ${short(order.id)}`,
      order.status,
      ...(order.device ? [order.device] : []),
      order.type,
      oneLine(order.request, 80),
      ...(waits && waits > now() ? [`espera hasta ${wallClock(waits).time}`] : []),
    ].join(' · ')
  }

  async function cloudList(): Promise<string> {
    const queue = await remote()
    if (typeof queue === 'string') return `Para ver las órdenes de la nube: ${queue}`
    try {
      const [orders, approvals] = [await queue.orders(), await queue.approvals()]
      if (orders.length === 0) return 'No hay órdenes en la nube.'
      const lines = orders.flatMap((order) => [
        cloudLine(order),
        ...approvals
          .filter((each) => each.orderId === order.id)
          .map((each) => `      por aprobar: ${oneLine(each.action, 80)}`),
        ...(order.result ? [`      resultado: ${oneLine(order.result, 200)}`] : []),
      ])
      return `En la nube:\n${lines.join('\n')}`
    } catch (error) {
      return explain(error)
    }
  }

  /** La aprobación, si sigue pendiente y es exactamente la que se mostró; si no, qué decir. */
  async function shown(queue: OrderQueue, approvalId: string, hash: string): Promise<Approval | string> {
    // Se relee: lo que se aprueba tiene que ser lo que se mostró.
    const current = (await queue.approvals()).find((each) => each.id === approvalId)
    if (!current) return 'No aprobé nada: esa aprobación ya no está pendiente.'
    if (current.payloadHash !== hash || payloadHash(current.action, current.preview, sha256) !== hash) {
      return 'No aprobé nada: el contenido cambió desde que lo mostré. Míralo otra vez con /aprobar.'
    }
    return current
  }

  const orderOf = async (queue: OrderQueue, approval: Approval) =>
    (await queue.orders()).find((each) => each.id === approval.orderId)

  /** `id`: el que el flujo de trabajo guardó antes, para no duplicar la orden. */
  async function note(input: Parameters<typeof createOrder>[0], id = newId()): Promise<OrderReply & { noted: boolean }> {
    let order: NewOrder
    try {
      order = createOrder(input, { id, createdAt: now().toISOString(), from: device })
    } catch {
      return { text: 'No pude anotar la orden: el pedido va de 1 a 4000 caracteres y el proyecto hasta 200.', noted: false }
    }
    // Antes que la bandeja: el ejecutor solo prepara lo anotado en su equipo.
    if (order.type === 'trabajo' && order.device === device) await rememberRequest(local, order, sha256)
    await outbox.add(order)
    syncLater()
    return { text: `Orden anotada: ${describeOrder(order)}`, noted: true }
  }

  async function cancelOrder(queue: OrderQueue, order: Order): Promise<string> {
    const effects = (await queue.cancel(order.id)) ? ' Ojo: ya había empezado a tener efectos.' : ''
    return `Cancelada: ${describeOrder(order)}${effects}`
  }

  return {
    /** Una orden «trabajo» del flujo, por el mismo camino que `/pedir`, `/commit`, `/push` y `/ejecutar`. */
    start: (id: string, project: string, request: string) => note({ type: 'trabajo', project, request }, id),

    /** Lo de `/cancelar` para la orden del flujo. `closed`: ya no queda nada abierto. */
    async cancelWork(id: string): Promise<{ closed: boolean; text: string }> {
      // Puede que siga en la bandeja: se intenta enviar antes de buscarla.
      syncLater()
      let closed = false
      const reply = await online(async (queue) => {
        const unsent = (await outbox.pending()).some((each) => each.id === id)
        const order = (await queue.orders()).find((each) => each.id === id)
        if (!order) {
          closed = !unsent
          return { text: unsent ? 'La orden todavía no salió de este equipo: prueba con conexión.' : 'No encontré su orden en la nube.' }
        }
        if (FINISHED.includes(order.status)) {
          closed = true
          return { text: `Su orden ya había terminado.${order.effectStarted ? ' Ojo: tuvo efectos.' : ''}` }
        }
        const text = await cancelOrder(queue, order)
        closed = true
        return { text }
      })
      return { closed, text: reply.text }
    },

    async create(argument: string): Promise<OrderReply> {
      return argument ? note(parseRequest(argument)) : { text: USAGE }
    },

    async commit(argument: string): Promise<OrderReply> {
      const [, project, message] = /^@(\S+)\s+([\s\S]+)$/.exec(argument) ?? []
      const request = `/commit ${message ?? ''}`
      if (!project || parseWorkRequest(request).kind !== 'commit') return { text: COMMIT_USAGE }
      return note({ type: 'trabajo', project, request })
    },

    async push(argument: string): Promise<OrderReply> {
      const [, project] = /^@(\S+)$/.exec(argument) ?? []
      return project ? note({ type: 'trabajo', project, request: '/push' }) : { text: PUSH_USAGE }
    },

    async execute(argument: string): Promise<OrderReply> {
      const [, project, command] = /^@(\S+)\s+([\s\S]+)$/.exec(argument) ?? []
      if (!project) return { text: COMMAND_USAGE }
      const request = `/ejecutar ${command}`
      const parsed = parseWorkRequest(request)
      if (parsed.kind === 'ejecutar') return note({ type: 'trabajo', project, request })
      return { text: (parsed.kind === 'invalido' && COMMAND_ERRORS[parsed.reason]) || COMMAND_USAGE }
    },

    async list(): Promise<OrderReply> {
      // Primero la nube: espera el envío en curso, y así la bandeja se lee al día.
      const cloud = await cloudList()
      const unsent = (await outbox.pending()).map((order) => `  ${describeOrder(order)}`)
      const aside = (await outbox.aside()).map(
        (each) => `  ${short(each.id)} · ${oneLine(each.request, 80)} · ${oneLine(each.reason, 200)}`,
      )
      return {
        text: [
          ...(unsent.length > 0 ? ['Por enviar:', ...unsent] : []),
          ...(aside.length > 0 ? ['No se pudieron enviar:', ...aside] : []),
          cloud,
        ].join('\n'),
      }
    },

    approve: (ref: string) =>
      online(async (queue) => {
        const approval = await pendingApproval(queue, ref, '/aprobar')
        if (typeof approval === 'string') return { text: approval }
        if (payloadHash(approval.action, approval.preview, sha256) !== approval.payloadHash) {
          return {
            text: `No la apruebo: el contenido no coincide con su firma. Recházala con /rechazar ${short(approval.id)}.`,
          }
        }
        const order = await orderOf(queue, approval)
        const keyed = order?.device === device ? undefined : KEYED.get(approval.action)
        const text = [
          `Aprobación ${short(approval.id)} · orden ${short(approval.orderId)}`,
          ...(order ? wrap(`Pedido: ${oneLine(order.request, 200)}`) : []),
          // Entera y sin normalizar: es parte de lo que se firma.
          `Acción: ${visible(quoted(approval.action))}`,
          'Contenido exacto:',
          ...(VIEWS.get(approval.action)?.(approval.preview, '  ') ?? render(approval.preview, '  ')),
          // Junto a la pregunta: el comienzo de un diff largo ya no se ve.
          ...(WITH_DIFF.includes(approval.action) ? renderTotals(approval.preview, '') : []),
          ...(approval.action === COMMAND_ACTION ? renderCommandSummary(approval.preview, '') : []),
          ...(order?.effectStarted ? ['Ojo: esta orden ya tuvo efectos: revisa que no se repitan.'] : []),
          ...(keyed ? keyed.warning(order?.device ?? 'otro equipo').flatMap((line) => wrap(line)) : []),
          '¿Aprobar? Escribe «sí»; cualquier otra respuesta la deja pendiente.',
        ].join('\n')
        return { text, ask: { kind: 'aprobar', approvalId: approval.id, hash: approval.payloadHash } }
      }),

    reject: (ref: string) =>
      online(async (queue) => {
        const approval = await pendingApproval(queue, ref, '/rechazar')
        if (typeof approval === 'string') return { text: approval }
        // Antes que la nube: aunque no llegue, aquí ya no vale un «sí» anterior.
        await forgetYes(local, approval.id)
        await queue.resolveApproval(approval.id, false)
        return { text: `Rechazada: la orden ${short(approval.orderId)} queda cancelada.` }
      }),

    cancel: (ref: string) =>
      withOrder(ref, '/cancelar', async (queue, order) => {
        if (FINISHED.includes(order.status)) return { text: 'Esa orden ya terminó.' }
        return { text: await cancelOrder(queue, order) }
      }),

    confirm: (ref: string) =>
      withOrder(ref, '/confirmar', async (queue, order) => {
        if (order.status === 'por_revisar' || (order.status === 'por_confirmar' && order.effectStarted)) {
          const text = `Esa orden ya había empezado a tener efectos; volver a ejecutarla puede duplicarlos.\n${describeOrder(order)}\n¿Volver a ejecutarla? Escribe «sí».`
          return { text, ask: { kind: 'reintentar', orderId: order.id } }
        }
        if (order.status !== 'por_confirmar') return { text: 'Esa orden no espera confirmación.' }
        await queue.confirm(order.id)
        return { text: `Confirmada, vuelve a la cola: ${describeOrder(order)}` }
      }),

    /** La clave, tal como se escribió. No se guarda ni sale de aquí: solo su prueba. */
    async answerKey({ kind, approvalId, hash }: KeyNeeded, typed: string): Promise<OrderReply> {
      const keyed = [...KEYED.values()].find((each) => each.kind === kind)
      const problem = keyed?.check(typed)
      if (!keyed || problem) return { text: `No aprobé nada; sigue pendiente.${typed && problem ? ` ${problem}` : ''}` }
      return online(async (queue) => {
        const current = await shown(queue, approvalId, hash)
        if (typeof current === 'string') return { text: current }
        const proof = await keyed.prove(typed, { approvalId, orderId: current.orderId, hash })
        await queue.resolveApproval(approvalId, true, proof)
        return { text: `Aprobada: la orden vuelve a la cola. ${keyed.sent}` }
      })
    },

    /** La respuesta a una pregunta: solo «sí» hace algo. */
    async answer(question: Exclude<OrderQuestion, KeyNeeded>, line: string): Promise<OrderReply> {
      const yes = line.normalize('NFC').toLowerCase() === 'sí'
      if (question.kind === 'aprobar') {
        if (!yes) {
          await forgetYes(local, question.approvalId)
          return { text: 'No aprobé nada; sigue pendiente.' }
        }
        return online(async (queue) => {
          const current = await shown(queue, question.approvalId, question.hash)
          if (typeof current === 'string') return { text: current }
          const keyed = KEYED.get(current.action)
          let noted = false
          if (keyed) {
            const { approvalId, hash } = question
            if ((await orderOf(queue, current))?.device !== device) {
              return { text: keyed.prompt, ask: { kind: keyed.kind, approvalId, hash }, hidden: true }
            }
            // Antes que la nube: el ejecutor solo cree en el «sí» anotado aquí.
            await rememberYes(local, { approvalId, orderId: current.orderId, hash })
            noted = true
          }
          try {
            await queue.resolveApproval(question.approvalId, true)
          } catch (error) {
            if (!noted) throw error
            // No se borra solo: si lo que se perdió fue la respuesta, la aprobación pudo llegar.
            const undo = `/rechazar ${short(question.approvalId)}`
            return {
              text: `${explain(error)}\nTu «sí» quedó anotado en este equipo. Para retirarlo, usa ${undo} o contesta «no» a /aprobar.`,
            }
          }
          return { text: 'Aprobada: la orden vuelve a la cola.' }
        })
      }
      if (!yes) return { text: 'No la puse en la cola.' }
      return online(async (queue) => {
        // Antes que la nube: el ejecutor podría reclamarla enseguida.
        await setRequestUsed(local, question.orderId, false)
        await queue.confirm(question.orderId)
        return { text: 'Vuelve a la cola.' }
      })
    },
  }
}
