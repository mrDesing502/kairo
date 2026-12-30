import { z } from 'zod'
import type { Device } from '../tasks/task.js'
import { reasonFor, RemoteError, type RemoteErrorReason, type RpcClient, type RpcResult } from '../sync/remote.js'
import {
  APPROVAL_STATUSES,
  approvalSchema,
  orderSchema,
  type Approval,
  type Capability,
  type NewOrder,
  type Order,
} from './order.js'

/** Por qué la base dijo que no. */
export type Rejection = 'estado' | 'reserva' | 'aprobacion' | 'no_existe'

const REJECTIONS: Record<string, Rejection> = { KA001: 'estado', KA002: 'reserva', KA003: 'aprobacion', P0002: 'no_existe' }

export class QueueError extends RemoteError {
  constructor(
    reason: RemoteErrorReason,
    message: string,
    readonly rejection: Rejection | null = null,
  ) {
    super(reason, message)
    this.name = 'QueueError'
  }
}

export type Claim = { order: Order; claimToken: string }

export interface OrderQueue {
  /** Repetir el mismo id no duplica: gana la primera. */
  create(order: NewOrder): Promise<void>
  claim(device: Device, capabilities: Capability[]): Promise<Claim | null>
  confirm(id: string): Promise<void>
  /** Devuelve si la orden ya había tenido efectos al cancelarla. */
  cancel(id: string): Promise<boolean>
  renew(id: string, claimToken: string): Promise<void>
  requestApproval(input: {
    id: string
    orderId: string
    claimToken: string
    action: string
    preview: unknown
    payloadHash: string
  }): Promise<void>
  /** `proof`: la de la clave de comandos o de sesión, al aprobar desde otro equipo. */
  resolveApproval(id: string, approve: boolean, proof?: string): Promise<void>
  useApproval(id: string, claimToken: string, payloadHash: string): Promise<void>
  finish(id: string, claimToken: string, status: 'hecha' | 'fallida', result: string | null): Promise<void>
  /** Suelta la reserva sin cerrar. Con efectos queda `por_revisar` en vez de volver a la cola. */
  release(id: string, claimToken: string, delaySeconds: number): Promise<'en_cola' | 'por_revisar'>
  /** Las no terminadas y las últimas terminadas. */
  orders(): Promise<Order[]>
  /** Las aprobaciones pendientes. */
  approvals(): Promise<Approval[]>
  /** Todas las de una orden, en cualquier estado y en orden de creación. */
  approvalsFor(orderId: string): Promise<Approval[]>
}

export type Selection = {
  table: 'orders' | 'approvals'
  columns: string
  status: string[]
  /** Por `created_at`. */
  ascending: boolean
  limit: number
  /** Solo las aprobaciones de esta orden. */
  orderId?: string
}

/**
 * Las funciones de la base y una lectura con RLS. Cada app la adapta a su cliente de Supabase:
 * así core no depende de supabase-js ni de sus tipos.
 */
export interface QueueClient extends RpcClient {
  select(selection: Selection): PromiseLike<RpcResult>
}

async function unwrap(request: () => PromiseLike<RpcResult>): Promise<unknown> {
  let result: RpcResult
  try {
    result = await request()
  } catch (error) {
    throw new QueueError('sin_conexion', String(error))
  }
  const { data, error, status } = result
  if (error) {
    const code = error.code ?? ''
    throw new QueueError(reasonFor(status, code), error.message, REJECTIONS[code] ?? null)
  }
  return data
}

/** Solo lo que necesita la bandeja. */
export function createOrderSender(client: RpcClient): Pick<OrderQueue, 'create'> {
  return {
    async create(order) {
      await unwrap(() =>
        client.rpc('create_order', {
          p_id: order.id,
          p_type: order.type,
          p_request: order.request,
          p_project: order.project,
          p_needs: order.needs,
          p_created_at: order.createdAt,
          p_device: order.device,
        }),
      )
    },
  }
}

const object = z.record(z.string(), z.unknown())

/** La fila de Postgres con la forma de `Order`; lo que no se entienda no pasa el esquema. */
function toOrder(row: unknown): Order | null {
  const parsed = object.safeParse(row)
  if (!parsed.success) return null
  const { claimed_by, effect_started, created_at, not_before, ...rest } = parsed.data
  const created = new Date(typeof created_at === 'string' ? created_at : NaN)
  if (Number.isNaN(created.getTime())) return null
  const waits = typeof not_before === 'string' ? new Date(not_before) : null
  if (waits && Number.isNaN(waits.getTime())) return null
  const order = orderSchema.safeParse({
    ...rest,
    notBefore: waits ? waits.toISOString() : not_before,
    claimedBy: claimed_by,
    effectStarted: effect_started,
    createdAt: created.toISOString(),
  })
  return order.success ? order.data : null
}

function toApproval(row: unknown): Approval | null {
  const parsed = object.safeParse(row)
  if (!parsed.success) return null
  const { id, order_id, action, preview, payload_hash, status, proof } = parsed.data
  const approval = approvalSchema.safeParse({ id, orderId: order_id, action, preview, payloadHash: payload_hash, status, proof })
  return approval.success ? approval.data : null
}

const claimRows = z.array(z.looseObject({ claim_token: z.guid() }))

const ORDER_COLUMNS = 'id,type,request,project,needs,status,claimed_by,device,not_before,effect_started,result,created_at'
const APPROVAL_COLUMNS = 'id,order_id,action,preview,payload_hash,status'
/** Solo quien ejecuta necesita la prueba. */
const SIGNED_COLUMNS = `${APPROVAL_COLUMNS},proof`
const OPEN = ['en_cola', 'por_confirmar', 'en_curso', 'espera_aprobacion', 'por_revisar']
const CLOSED = ['hecha', 'fallida', 'cancelada']

export function createSupabaseQueue(client: QueueClient): OrderQueue {
  const call = (fn: string, args: Record<string, unknown>) => unwrap(() => client.rpc(fn, args))

  async function rows<T>(selection: Selection, convert: (row: unknown) => T | null): Promise<T[]> {
    const data = await unwrap(() => client.select(selection))
    if (!Array.isArray(data)) throw new QueueError('otro', 'Respuesta inesperada de la cola')
    return data.map(convert).filter((item) => item !== null)
  }

  const listOrders = (status: string[], ascending: boolean, limit: number) =>
    rows({ table: 'orders', columns: ORDER_COLUMNS, status, ascending, limit }, toOrder)

  return {
    ...createOrderSender(client),
    async claim(device, capabilities) {
      const data = await call('claim_order', { p_device: device, p_capabilities: capabilities })
      const parsed = claimRows.safeParse(data)
      const row = parsed.data?.[0]
      if (parsed.success && !row) return null
      const order = toOrder(row)
      if (!row || !order) throw new QueueError('otro', 'Respuesta inesperada al reclamar')
      return { order, claimToken: row.claim_token }
    },
    async confirm(id) {
      await call('confirm_order', { p_id: id })
    },
    async cancel(id) {
      const effects = z.boolean().safeParse(await call('cancel_order', { p_id: id }))
      if (!effects.success) throw new QueueError('otro', 'Respuesta inesperada al cancelar')
      return effects.data
    },
    async renew(id, claimToken) {
      await call('renew_order', { p_id: id, p_claim_token: claimToken })
    },
    async requestApproval({ id, orderId, claimToken, action, preview, payloadHash }) {
      await call('request_approval', {
        p_id: id,
        p_order_id: orderId,
        p_claim_token: claimToken,
        p_action: action,
        p_preview: preview,
        p_payload_hash: payloadHash,
      })
    },
    async resolveApproval(id, approve, proof) {
      await call('resolve_approval', { p_id: id, p_approve: approve, ...(proof === undefined ? {} : { p_proof: proof }) })
    },
    async useApproval(id, claimToken, payloadHash) {
      await call('use_approval', { p_id: id, p_claim_token: claimToken, p_hash: payloadHash })
    },
    async finish(id, claimToken, status, result) {
      await call('finish_order', { p_id: id, p_claim_token: claimToken, p_status: status, p_result: result })
    },
    async release(id, claimToken, delaySeconds) {
      const args = { p_id: id, p_claim_token: claimToken, p_delay_seconds: delaySeconds }
      const status = z.enum(['en_cola', 'por_revisar']).safeParse(await call('release_order', args))
      if (!status.success) throw new QueueError('otro', 'Respuesta inesperada al devolver')
      return status.data
    },
    async orders() {
      const open = await listOrders(OPEN, true, 200)
      return [...open, ...(await listOrders(CLOSED, false, 10))]
    },
    async approvals() {
      return rows(
        { table: 'approvals', columns: APPROVAL_COLUMNS, status: ['pendiente'], ascending: true, limit: 100 },
        toApproval,
      )
    },
    async approvalsFor(orderId) {
      const status = [...APPROVAL_STATUSES]
      return rows(
        { table: 'approvals', columns: SIGNED_COLUMNS, status, ascending: true, limit: 1000, orderId },
        toApproval,
      )
    },
  }
}

export type AsideOrder = { id: string; request: string; reason: string }

/** Órdenes creadas aquí que todavía no confirmó la nube. */
export interface Outbox {
  /** Con un id repetido se conserva la primera. */
  add(order: NewOrder): Promise<void>
  /** En el orden en que se anotaron. */
  pending(): Promise<NewOrder[]>
  remove(id: string): Promise<void>
  /** La saca de los pendientes sin borrarla. */
  setAside(id: string, reason: string): Promise<void>
  aside(): Promise<AsideOrder[]>
}

/** Bandeja sin disco: para pruebas. */
export function createMemoryOutbox(): Outbox {
  const items = new Map<string, { order: NewOrder; reason: string | null }>()
  return {
    async add(order) {
      if (!items.has(order.id)) items.set(order.id, { order: copy(order), reason: null })
    },
    async pending() {
      return [...items.values()].filter((item) => item.reason === null).map((item) => copy(item.order))
    },
    async remove(id) {
      items.delete(id)
    },
    async setAside(id, reason) {
      const item = items.get(id)
      if (item) item.reason = reason
    },
    async aside() {
      return [...items.values()].flatMap(({ order, reason }) =>
        reason === null ? [] : [{ id: order.id, request: order.request, reason }],
      )
    },
  }
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * Envía la bandeja. Cada orden se quita solo cuando la nube confirma; si la respuesta se pierde,
 * se reenvía con el mismo id y no se duplica.
 */
export async function sendOutbox(outbox: Outbox, sender: Pick<OrderQueue, 'create'>): Promise<void> {
  for (const order of await outbox.pending()) {
    try {
      await sender.create(order)
    } catch (error) {
      if (!(error instanceof RemoteError && error.reason === 'invalido')) throw error
      await outbox.setAside(order.id, error.message)
      continue
    }
    await outbox.remove(order.id)
  }
}
