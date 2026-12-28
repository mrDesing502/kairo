import {
  createOrder,
  ORDER_TYPES,
  payloadHash,
  QueueError,
  RemoteError,
  type Approval,
  type NewOrder,
  type Order,
  type OrderQueue,
  type OrderType,
  type Outbox,
} from '@kairo/core'

/** Preguntas que esperan un «sí». */
export type OrderQuestion = { kind: 'aprobar'; approvalId: string } | { kind: 'reintentar'; orderId: string }

export type OrderReply = { text: string; ask?: OrderQuestion }

type Deps = {
  outbox: Outbox
  sha256: (text: string) => string
  now: () => Date
  newId: () => string
  syncLater: () => void
  /** La cola remota, o el motivo por el que no se puede usar. */
  remote: () => Promise<OrderQueue | string>
}

const USAGE = 'Escribe qué pedir: /pedir [correo:|documento:|evento:] [@proyecto] <texto>'
const MIN_REF = 4
const FINISHED = ['hecha', 'fallida', 'cancelada']

const short = (id: string) => id.slice(0, 8)

/** Todo lo que no se ve o mueve el texto: controles, formato, espacios raros y rellenos en blanco. */
const UNSEEN = String.raw`(?![\n ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]`
const unseen = new RegExp(UNSEEN, 'gu')
/** Barras que, sin doblarlas, se leerían como parte de un escape. */
const ambiguousSlashes = new RegExp(String.raw`\\+(?=u\{|${UNSEEN})`, 'gu')

/** Se escapa en vez de quitarse: lo que se aprueba tiene que verse entero. */
const visible = (text: string) => text.replace(unseen, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`)

/** En una sola línea, para que un texto ajeno no finja otras líneas de la lista. */
function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return visible(flat.length > max ? `${flat.slice(0, max)}…` : flat)
}

/**
 * El contenido completo y sin ambigüedad: los textos van entre comillas y los de varias líneas,
 * con «|» delante de cada una, para que ninguno pueda hacerse pasar por otro campo.
 */
function render(value: unknown, indent: string): string[] {
  // En los bloques las barras van tal cual, así que se doblan las que imitarían un escape (JSON ya lo hace).
  if (typeof value === 'string' && value.includes('\n')) {
    return value.split('\n').map((line) => `${indent}| ${line.replace(ambiguousSlashes, '$&$&')}`)
  }
  if (typeof value !== 'object' || value === null) return [`${indent}${JSON.stringify(value)}`]
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((item) => ['-', item])
    : Object.entries(value).map(([key, item]) => [`${JSON.stringify(key)}:`, item])
  if (entries.length === 0) return [`${indent}${Array.isArray(value) ? '[]' : '{}'}`]
  return entries.flatMap(([label, item]) => {
    const nested = render(item, `${indent}  `)
    const inline = typeof item === 'string' ? !item.includes('\n') : typeof item !== 'object' || item === null
    return inline ? [`${indent}${label} ${nested[0]?.slice(indent.length + 2)}`] : [`${indent}${label}`, ...nested]
  })
}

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

export function createOrderCommands({ outbox, sha256, now, newId, syncLater, remote }: Deps) {
  /** Hace algo en la nube, explicando por qué no se puede. */
  async function online(work: (queue: OrderQueue) => Promise<OrderReply>): Promise<OrderReply> {
    const queue = await remote()
    if (typeof queue === 'string') return { text: queue }
    try {
      return await work(queue)
    } catch (error) {
      return { text: explain(error) }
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

  async function cloudList(): Promise<string> {
    const queue = await remote()
    if (typeof queue === 'string') return `Para ver las órdenes de la nube: ${queue}`
    try {
      const [orders, approvals] = [await queue.orders(), await queue.approvals()]
      if (orders.length === 0) return 'No hay órdenes en la nube.'
      const lines = orders.flatMap((order) => [
        `  ${short(order.id)} · ${order.status} · ${order.type} · ${oneLine(order.request, 80)}`,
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

  return {
    async create(argument: string): Promise<OrderReply> {
      if (!argument) return { text: USAGE }
      let order: NewOrder
      try {
        order = createOrder(parseRequest(argument), { id: newId(), createdAt: now().toISOString() })
      } catch {
        return { text: 'No pude anotar la orden: el pedido va de 1 a 4000 caracteres y el proyecto hasta 200.' }
      }
      await outbox.add(order)
      syncLater()
      return { text: `Orden anotada: ${describeOrder(order)}` }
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
        const order = (await queue.orders()).find((each) => each.id === approval.orderId)
        const text = [
          `Aprobación ${short(approval.id)} · orden ${short(approval.orderId)}`,
          ...(order ? [`Pedido: ${oneLine(order.request, 200)}`] : []),
          // Entera y sin normalizar: es parte de lo que se firma.
          `Acción: ${visible(JSON.stringify(approval.action))}`,
          'Contenido exacto:',
          visible(render(approval.preview, '  ').join('\n')),
          '¿Aprobar? Escribe «sí»; cualquier otra respuesta la deja pendiente.',
        ].join('\n')
        return { text, ask: { kind: 'aprobar', approvalId: approval.id } }
      }),

    reject: (ref: string) =>
      online(async (queue) => {
        const approval = await pendingApproval(queue, ref, '/rechazar')
        if (typeof approval === 'string') return { text: approval }
        await queue.resolveApproval(approval.id, false)
        return { text: `Rechazada: la orden ${short(approval.orderId)} queda cancelada.` }
      }),

    cancel: (ref: string) =>
      withOrder(ref, '/cancelar', async (queue, order) => {
        if (FINISHED.includes(order.status)) return { text: 'Esa orden ya terminó.' }
        const effects = (await queue.cancel(order.id)) ? ' Ojo: ya había empezado a tener efectos.' : ''
        return { text: `Cancelada: ${describeOrder(order)}${effects}` }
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

    /** La respuesta a una pregunta: solo «sí» hace algo. */
    async answer(question: OrderQuestion, line: string): Promise<OrderReply> {
      const yes = line.normalize('NFC').toLowerCase() === 'sí'
      if (question.kind === 'aprobar') {
        if (!yes) return { text: 'No aprobé nada; sigue pendiente.' }
        return online(async (queue) => {
          await queue.resolveApproval(question.approvalId, true)
          return { text: 'Aprobada: la orden vuelve a la cola.' }
        })
      }
      if (!yes) return { text: 'No la puse en la cola.' }
      return online(async (queue) => {
        await queue.confirm(question.orderId)
        return { text: 'Vuelve a la cola.' }
      })
    },
  }
}
