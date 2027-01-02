/**
 * El flujo de trabajo: de «en <proyecto>, <pedido>» hasta el push. Solo encadena órdenes; cada una conserva
 * sus aprobaciones. Nunca reintenta solo ni espera una respuesta: guarda en qué paso va y pregunta.
 */
import { APPLY_ACTION, claudeFailed, COMMAND_ACTION, COMMIT_ACTION, grantOpus, PUSH_ACTION, takeOpus, type LocalState } from '@kairo/agent'
import {
  readCodeOrder,
  readFlowPhrase,
  RemoteError,
  type Approval,
  type Order,
  type OrderQueue,
  type Outbox,
} from '@kairo/core'
import { z } from 'zod'
import { requestProblem, type createOrderCommands, type OrderQuestion } from './orders.js'
import { oneLine } from './show.js'
import type { WorkEvent } from './work.js'

const KEY = 'flujo'
const MAX_REQUEST = 4000
const MAX_COMMIT = 72

const flowSchema = z
  .strictObject({
    project: z.string().min(1).max(200),
    request: z.string().min(1).max(MAX_REQUEST),
    step: z.enum(['cambios', 'pruebas', 'commit', 'push']),
    /** `orden` y `revisar` siguen una orden; `oferta` y `opus` esperan respuesta; `parado`, a «sigue». */
    phase: z.enum(['orden', 'revisar', 'oferta', 'opus', 'parado']),
    orderId: z.guid().nullable(),
    /** El mensaje de commit que escribió la persona. */
    message: z.string().min(1).max(MAX_REQUEST).optional(),
    opus: z.boolean().optional(),
    testsFailed: z.boolean().optional(),
  })
  .refine((flow) => (flow.phase === 'orden' || flow.phase === 'revisar') === (flow.orderId !== null))

type Flow = z.infer<typeof flowSchema>
type Step = Flow['step']

export type FlowQuestion = { kind: 'flujo'; step: Step }

export type FlowReply = { text: string; ask?: FlowQuestion | OrderQuestion }

type Deps = {
  local: LocalState
  outbox: Outbox
  newId: () => string
  syncLater: () => void
  orders: Pick<ReturnType<typeof createOrderCommands>, 'start' | 'approve' | 'cancelWork'>
  /** La cola remota, o el motivo por el que no se puede usar. */
  remote: () => Promise<OrderQueue | string>
  /** Por qué aquí no se puede trabajar en proyectos; `null` si se puede. */
  unavailable: () => string | null
  project: { exists(name: string): Promise<boolean>; hasTests(name: string): Promise<boolean> }
}

type Seen =
  | { kind: 'sin_nube'; why: string }
  | { kind: 'sin_enviar' }
  | { kind: 'apartada'; reason: string }
  | { kind: 'falta' }
  | { kind: 'hay'; order: Order; approvals: Approval[] }

const NONE = 'No hay ningún trabajo abierto.'
const FINISHED = ['hecha', 'fallida', 'cancelada']
const NAMES: Record<Step, string> = { cambios: 'los cambios', pruebas: 'las pruebas', commit: 'el commit', push: 'la subida' }
const AGAIN = '«sigue con el trabajo» vuelve a ofrecer este paso; «deja el trabajo» lo cierra.'

const short = (id: string) => id.slice(0, 8)
const yes = (line: string) => /^(?:sí|si)[.!]?$/i.test(line)
const no = (line: string) => /^no[.!]?$/i.test(line)

/** La primera línea del pedido, cortada por palabras. */
export function commitMessage(request: string): string {
  const line = (request.split('\n')[0] ?? '').replace(/[\s\p{Cc}]+/gu, ' ').trim().replace(/[.!]+$/, '')
  const chars = Array.from(line)
  if (chars.length <= MAX_COMMIT) return line || 'Cambios pedidos a Kairo'
  const cut = chars.slice(0, MAX_COMMIT + 1).join('')
  const space = cut.lastIndexOf(' ')
  return space > MAX_COMMIT / 2 ? cut.slice(0, space) : chars.slice(0, MAX_COMMIT).join('')
}

export function createFlow({ local, outbox, newId, syncLater, orders, remote, unavailable, project }: Deps) {
  /** `undefined`: todavía sin leer. */
  let cache: Flow | null | undefined
  /** Hay algo que mirar o preguntar en un tic. */
  let stale = true
  /** Las órdenes que este flujo siguió: sus avisos son suyos. */
  const mine = new Set<string>()

  async function load(): Promise<Flow | null> {
    if (cache !== undefined) return cache
    const raw = await local.get(KEY)
    if (!raw) return (cache = null)
    try {
      cache = flowSchema.parse(JSON.parse(raw))
    } catch {
      // Dañado: se olvida.
      await local.set(KEY, '')
      cache = null
    }
    if (cache?.orderId) mine.add(cache.orderId)
    return cache
  }

  async function save(flow: Flow | null): Promise<void> {
    await local.set(KEY, flow ? JSON.stringify(flow) : '')
    cache = flow
    if (flow?.orderId) mine.add(flow.orderId)
  }

  const halted = (flow: Flow, patch: Partial<Flow> = {}) => save({ ...flow, phase: 'parado', orderId: null, ...patch })

  async function offer(flow: Flow): Promise<FlowReply> {
    stale = false
    return { text: await question(flow), ask: { kind: 'flujo', step: flow.step } }
  }

  async function question(flow: Flow): Promise<string> {
    if (flow.phase === 'opus') return '¿Lo intento con Opus? Es una sola vez. «sí» o «no».'
    if (flow.step === 'cambios') return '¿Vuelvo a pedir el cambio a Claude? «sí» o «no».'
    if (flow.step === 'push') return '¿Subo la rama? «sí» o «no».'
    if (flow.step === 'commit') {
      const failed = flow.testsFailed ? 'Ojo: las pruebas fallaron.\n' : ''
      const message = oneLine(flow.message ?? commitMessage(flow.request), 200)
      return `${failed}¿Hago el commit con el mensaje «${message}»? «sí», «no», o «mensaje: <texto>» para cambiarlo.`
    }
    return (await project.hasTests(flow.project))
      ? '¿Corro `npm test`? «sí», «no», u otro comando escrito como «corre <comando>».'
      : 'No encontré un guion «test» en package.json. Escribe «corre <comando>» para probar, o «no».'
  }

  /** Pasa al paso siguiente y lo ofrece. */
  async function advance(flow: Flow, step: Step, lead: string): Promise<FlowReply> {
    const next: Flow = { ...flow, step, phase: 'oferta', orderId: null }
    await save(next)
    const reply = await offer(next)
    return { ...reply, text: `${lead}\n${reply.text}` }
  }

  /** Anota la orden del paso. El id se guarda antes: si Kairo se cierra en medio, no se duplica. */
  async function launch(previous: Flow | null, flow: Flow, request: string, opus = false): Promise<FlowReply> {
    const why = unavailable()
    if (why) return { text: why }
    const id = newId()
    await save({ ...flow, phase: 'orden', orderId: id, opus })
    // Antes que la bandeja: el ejecutor podría reclamarla enseguida.
    if (opus) await grantOpus(local, id)
    const noted = await orders.start(id, flow.project, request)
    if (!noted.noted) {
      await takeOpus(local, id)
      await save(previous)
      return { text: noted.text }
    }
    stale = false
    return { text: opus ? `${noted.text}\nCon Opus, solo para esta vez.` : noted.text }
  }

  async function consult(id: string): Promise<Seen> {
    const queue = await remote()
    if (typeof queue === 'string') return { kind: 'sin_nube', why: queue }
    // La bandeja antes que la nube: solo se quita de ella cuando la nube confirma.
    if ((await outbox.pending()).some((each) => each.id === id)) {
      syncLater()
      return { kind: 'sin_enviar' }
    }
    const rejected = (await outbox.aside()).find((each) => each.id === id)
    if (rejected) return { kind: 'apartada', reason: rejected.reason }
    try {
      const order = (await queue.orders()).find((each) => each.id === id)
      if (!order) return { kind: 'falta' }
      const approvals = FINISHED.includes(order.status) ? await queue.approvalsFor(id) : []
      return { kind: 'hay', order, approvals }
    } catch (error) {
      if (!(error instanceof RemoteError)) throw error
      return { kind: 'sin_nube', why: 'No pude consultar la nube: revisa la conexión y prueba otra vez.' }
    }
  }

  const reviewText = (order: Order) =>
    `La orden ${short(order.id)} quedó por revisar: no sé si llegó a hacerse.${resultText(order)}\n` +
    `No la repito. Compruébalo y usa /confirmar ${short(order.id)}, o «deja el trabajo».`

  const resultText = (order: Order, max = 400) => (order.result ? `\nResultado: ${oneLine(order.result, max)}` : '')

  function statusText(order: Order): string {
    const id = short(order.id)
    if (order.status === 'en_curso') return `La orden ${id} está en curso.`
    if (order.status === 'en_cola') return `La orden ${id} está en cola.${resultText(order)}`
    if (order.status === 'por_confirmar') return `La orden ${id} espera tu confirmación: /confirmar ${id}, o «deja el trabajo».`
    if (order.status === 'espera_aprobacion') return `La orden ${id} espera tu aprobación.`
    if (order.status === 'por_revisar') return reviewText(order)
    return `La orden ${id} terminó: ${order.status}.`
  }

  /** La orden terminó: avanza o se detiene. */
  async function finished(flow: Flow, order: Order, approvals: Approval[]): Promise<FlowReply> {
    const id = short(order.id)
    // Lo que de verdad se ejecutó, no lo que diga el texto del resultado.
    const used = (action: string) => approvals.some((each) => each.action === action && each.status === 'usada')
    const output = flow.step === 'pruebas' && used(COMMAND_ACTION) ? `\nSalida: /salida ${id}` : ''

    if (order.status === 'cancelada') {
      await halted(flow)
      const effects = order.effectStarted ? ' Ojo: había empezado a tener efectos.' : ''
      return { text: `La orden ${id} se canceló o se rechazó.${effects}\nMe detengo en ${NAMES[flow.step]}. ${AGAIN}` }
    }

    if (order.status === 'fallida') {
      const why = `${resultText(order)}${output}`
      if (flow.step === 'cambios' && !flow.opus && (await claudeFailed(local, order.id))) {
        const next: Flow = { ...flow, phase: 'opus', orderId: null }
        await save(next)
        const reply = await offer(next)
        return { ...reply, text: `Claude falló en la orden ${id}.${why}\n${reply.text}` }
      }
      if (flow.step === 'pruebas' && used(COMMAND_ACTION)) {
        await halted(flow, { step: 'commit', testsFailed: true })
        return { text: `Las pruebas fallaron.${why}\nMe detengo. «sigue con el trabajo» ofrece el commit igualmente; «deja el trabajo» lo cierra.` }
      }
      await halted(flow)
      return { text: `La orden ${id} falló.${why}\nMe detengo en ${NAMES[flow.step]}. ${AGAIN}` }
    }

    if (flow.step === 'cambios') {
      if (used(APPLY_ACTION)) return advance(flow, 'pruebas', `Cambios aplicados.${resultText(order)}`)
      await save(null)
      return { text: `Claude no cambió nada: no hay pruebas ni commit que ofrecer. Termino el trabajo.${resultText(order, 2000)}` }
    }
    if (flow.step === 'pruebas') {
      if (used(COMMAND_ACTION)) return advance(flow, 'commit', `Las pruebas pasaron.${output}`)
      await halted(flow)
      return { text: `El comando no llegó a ejecutarse.${resultText(order)}\n${AGAIN}` }
    }
    if (flow.step === 'commit' && used(COMMIT_ACTION)) return advance(flow, 'push', `Commit hecho.${resultText(order)}`)
    await save(null)
    const pushed = flow.step === 'push' && used(PUSH_ACTION)
    return { text: `${pushed ? 'Trabajo terminado.' : 'No hizo falta hacer nada más. Termino el trabajo.'}${resultText(order)}` }
  }

  /** Mira la orden del paso. `null`: en un tic no hay nada que decir. */
  async function check(flow: Flow, asked: boolean): Promise<FlowReply | null> {
    const id = flow.orderId
    if (!id) return null
    const seen = await consult(id)
    // Sin nube o sin enviar, se vuelve a mirar en otro tic.
    if (seen.kind === 'sin_nube') return asked ? { text: seen.why } : null
    if (seen.kind === 'sin_enviar') {
      return asked ? { text: `La orden ${short(id)} todavía no salió de este equipo: saldrá al haber conexión.` } : null
    }
    stale = false
    if (seen.kind === 'apartada') {
      await halted(flow)
      return { text: `La nube no aceptó la orden ${short(id)}: ${oneLine(seen.reason, 200)}\n${AGAIN}` }
    }
    if (seen.kind === 'falta') {
      await save(null)
      return { text: `No encuentro la orden ${short(id)} del trabajo: no llegó a anotarse o ya es antigua. Lo dejo; mira /ordenes.` }
    }
    const { order, approvals } = seen
    if (FINISHED.includes(order.status)) return finished(flow, order, approvals)
    const phase = order.status === 'por_revisar' ? 'revisar' : 'orden'
    if (phase !== flow.phase) await save({ ...flow, phase })
    if (order.status === 'espera_aprobacion') {
      const reply = await orders.approve(order.id)
      if (reply.offline) {
        stale = true
        return asked ? { text: reply.text } : null
      }
      return { text: reply.text, ask: reply.ask?.kind === 'aprobar' ? { ...reply.ask, flow: true } : undefined }
    }
    const running = order.status === 'en_cola' || order.status === 'en_curso'
    return running && !asked ? null : { text: statusText(order) }
  }

  async function view(flow: Flow): Promise<FlowReply> {
    const head = `Trabajo en ${oneLine(flow.project, 60)}: «${oneLine(flow.request, 80)}»`
    if (!flow.orderId) {
      const where = flow.phase === 'parado' ? 'Detenido en' : 'Espera tu respuesta sobre'
      return { text: `${head}\n${where} ${NAMES[flow.step]}. «sigue con el trabajo» continúa.` }
    }
    const why = unavailable()
    if (why) return { text: `${head}\n${why}` }
    const seen = await consult(flow.orderId)
    const id = short(flow.orderId)
    if (seen.kind === 'sin_nube') return { text: `${head}\n${seen.why}` }
    if (seen.kind === 'sin_enviar') return { text: `${head}\nLa orden ${id} todavía no salió de este equipo.` }
    if (seen.kind !== 'hay') return { text: `${head}\nNo encuentro la orden ${id}: escribe «sigue con el trabajo».` }
    // Solo lee: si ya terminó, lo atiende el tic.
    if (FINISHED.includes(seen.order.status)) stale = true
    return { text: `${head}\nPaso: ${NAMES[flow.step]}. ${statusText(seen.order)}` }
  }

  async function resume(flow: Flow): Promise<FlowReply> {
    const why = unavailable()
    if (why) return { text: why }
    if (flow.orderId) return (await check(flow, true)) ?? { text: 'Sin novedades.' }
    if (flow.phase !== 'parado') return offer(flow)
    const next: Flow = { ...flow, phase: 'oferta' }
    await save(next)
    return offer(next)
  }

  async function leave(flow: Flow): Promise<FlowReply> {
    let cancelled = ''
    if (flow.orderId) {
      const result = await orders.cancelWork(flow.orderId)
      if (!result.closed) return { text: `${result.text}\nNo dejé el trabajo.` }
      await takeOpus(local, flow.orderId)
      cancelled = `${result.text}\n`
    }
    await save(null)
    return {
      text: `${cancelled}Dejé el trabajo en ${oneLine(flow.project, 60)}. No deshago nada: lo que ya se aplicó se queda en el proyecto.`,
    }
  }

  async function start(line: string): Promise<FlowReply | null> {
    const said = readCodeOrder(line)
    if (!said || !(await project.exists(said.project))) return null
    const why = unavailable()
    if (why) return { text: why }
    const open = await load()
    if (open) {
      return {
        text: `Ya hay un trabajo abierto en ${oneLine(open.project, 60)}: «${oneLine(open.request, 80)}». Para empezar otro, escribe «deja el trabajo».`,
      }
    }
    if (said.request.startsWith('/')) {
      return { text: 'El pedido no puede empezar por «/». Para un comando usa /commit, /push o /ejecutar. No anoté nada.' }
    }
    if (said.request.length > MAX_REQUEST) return { text: `El pedido admite hasta ${MAX_REQUEST} caracteres. No anoté nada.` }
    const flow: Flow = { project: said.project, request: said.request, step: 'cambios', phase: 'parado', orderId: null }
    return launch(null, flow, said.request, said.opus)
  }

  return {
    load,

    /** Tras entrar o tocar órdenes: en el próximo tic se vuelve a mirar. */
    refresh(): void {
      stale = true
    },

    /** Si el suceso es de una orden del flujo, el aviso lo da él. */
    claim({ orderId }: WorkEvent): boolean {
      if (cache?.orderId === orderId) stale = true
      return mine.has(orderId)
    },

    /** Solo sin otra pregunta pendiente. */
    async tick(): Promise<FlowReply | null> {
      const flow = await load()
      if (!flow || !stale || unavailable()) return null
      if (flow.orderId) return check(flow, false)
      if (flow.phase === 'parado') {
        stale = false
        return null
      }
      return offer(flow)
    },

    /** `null` si la línea no es del flujo. */
    async say(line: string): Promise<FlowReply | null> {
      const phrase = readFlowPhrase(line)
      if (!phrase) return start(line)
      const flow = await load()
      if (!flow) return { text: NONE }
      if (phrase === 'ver') return view(flow)
      return phrase === 'seguir' ? resume(flow) : leave(flow)
    },

    /** Solo valen las respuestas exactas; `null`: la línea es otra cosa y el flujo sigue esperando. */
    async answer(pending: FlowQuestion, line: string): Promise<FlowReply | null> {
      const flow = await load()
      if (!flow || flow.orderId || flow.step !== pending.step) return null
      if (flow.phase === 'opus' || flow.step === 'cambios') {
        if (yes(line)) return launch(flow, flow, flow.request, flow.phase === 'opus')
        if (!no(line)) return null
        await halted(flow)
        return { text: `De acuerdo, no lo pido. ${AGAIN}` }
      }
      if (flow.step === 'pruebas') {
        if (no(line)) return advance(flow, 'commit', 'Sin pruebas.')
        const other = /^corre[\s:]+(\S[\s\S]*)$/i.exec(line)?.[1]
        if (!other && !yes(line)) return null
        if (!other && !(await project.hasTests(flow.project))) {
          return { text: 'No hay un guion «test»: escribe «corre <comando>» o «no».', ask: pending }
        }
        const request = `/ejecutar ${other ?? 'npm test'}`
        const problem = requestProblem(request)
        return problem ? { text: problem, ask: pending } : launch(flow, flow, request)
      }
      if (no(line)) {
        await save(null)
        const left = flow.step === 'commit' ? 'los cambios quedan aplicados sin commit' : 'la rama queda sin subir'
        return { text: `De acuerdo. Termino el trabajo: ${left}.` }
      }
      if (flow.step === 'push') return yes(line) ? launch(flow, flow, '/push') : null
      const message = /^mensaje\s*:\s*(\S[\s\S]*)$/i.exec(line)?.[1]
      if (message) {
        const problem = requestProblem(`/commit ${message}`)
        if (problem || message.length > MAX_REQUEST - 10) return { text: problem ?? 'Ese mensaje es demasiado largo.', ask: pending }
        const next: Flow = { ...flow, message }
        await save(next)
        return offer(next)
      }
      return yes(line) ? launch(flow, flow, `/commit ${flow.message ?? commitMessage(flow.request)}`) : null
    },
  }
}
