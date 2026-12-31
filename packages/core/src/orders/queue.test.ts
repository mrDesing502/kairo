import { describe, expect, it } from 'vitest'
import { createClock } from '../record/stamp.js'
import { createRecord } from '../record/record.js'
import { createMemoryStore } from '../sync/memory-store.js'
import { RemoteError, type Remote, type RpcResult } from '../sync/remote.js'
import { createSync } from '../sync/sync.js'
import { createOrder, type NewOrder } from './order.js'
import { createMemoryOutbox, createSupabaseQueue, QueueError, sendOutbox, type QueueClient, type Selection } from './queue.js'

const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const order = (n: number, request = `pedido ${n}`): NewOrder =>
  createOrder({ type: 'trabajo', request }, { id: id(n), createdAt: '2026-12-27T16:00:00.000Z' })

/** Como `create_order`: gana la primera. `lose` guarda pero pierde la respuesta. */
function fakeServer() {
  const orders = new Map<string, NewOrder>()
  const control = { lose: false, down: false, reject: '' }
  return {
    orders,
    control,
    async create(incoming: NewOrder) {
      if (control.down) throw new RemoteError('sin_conexion')
      if (incoming.request === control.reject) throw new RemoteError('invalido', 'no vale')
      if (!orders.has(incoming.id)) orders.set(incoming.id, incoming)
      if (control.lose) throw new RemoteError('sin_conexion')
    },
  }
}

describe('bandeja', () => {
  it('repetir el mismo id conserva la primera', async () => {
    const outbox = createMemoryOutbox()
    await outbox.add(order(1))
    await outbox.add(order(1, 'otra'))
    expect(await outbox.pending()).toEqual([order(1)])
  })

  it('si se pierde la respuesta queda una sola orden y se quita solo al confirmarse', async () => {
    const outbox = createMemoryOutbox()
    const server = fakeServer()
    await outbox.add(order(1))
    server.control.lose = true
    await expect(sendOutbox(outbox, server)).rejects.toThrow(RemoteError)
    expect(await outbox.pending()).toHaveLength(1)
    server.control.lose = false
    await sendOutbox(outbox, server)
    expect(server.orders.size).toBe(1)
    expect(await outbox.pending()).toEqual([])
  })

  it('aparta la rechazada por inválida y envía las demás', async () => {
    const outbox = createMemoryOutbox()
    const server = fakeServer()
    server.control.reject = 'mala'
    await outbox.add(order(1, 'mala'))
    await outbox.add(order(2))
    await sendOutbox(outbox, server)
    expect([...server.orders.keys()]).toEqual([id(2)])
    expect(await outbox.pending()).toEqual([])
    expect(await outbox.aside()).toEqual([{ id: id(1), request: 'mala', reason: 'no vale' }])
  })
})

describe('createSync con bandeja', () => {
  const empty: Remote = { now: async () => 0, push: async () => {}, pull: async (after) => ({ records: [], cursor: after }) }
  const clock = () => createClock('pc', () => 1000)

  it('envía las órdenes en syncNow', async () => {
    const outbox = createMemoryOutbox()
    const server = fakeServer()
    await outbox.add(order(1))
    const sync = createSync(createMemoryStore(), empty, clock(), () => sendOutbox(outbox, server))
    expect(await sync.syncNow()).toBe('al_dia')
    expect(server.orders.size).toBe(1)
  })

  it('un fallo de la cola no frena las tareas', async () => {
    const store = createMemoryStore()
    await store.saveLocal(createRecord('task', 't', { title: 't' }, clock(), '2026-12-27T16:00:00.000Z'))
    const sync = createSync(store, empty, clock(), () => Promise.reject(new RemoteError('otro')))
    expect(await sync.syncNow()).toBe('error')
    expect(await store.pending(10)).toEqual([])
  })
})

type Call = { fn: string; args: Record<string, unknown> }

function fakeClient(result: Partial<RpcResult>, tables: Record<string, unknown[]> = {}) {
  const calls: Call[] = []
  const selected: Selection[] = []
  const client: QueueClient = {
    async rpc(fn, args) {
      calls.push({ fn, args })
      return { data: null, error: null, status: 200, ...result }
    },
    async select(selection) {
      selected.push(selection)
      return { data: tables[selection.table] ?? [], error: null, status: 200, ...result }
    },
  }
  return { client, calls, selected }
}

const row = {
  user_id: id(9), id: id(1), type: 'trabajo', request: 'x', project: null, needs: ['claude'], status: 'en_curso',
  claimed_by: 'pc', claim_token: id(2), lease_until: '2026-12-27T16:02:00+00:00', effect_started: false,
  result: null, created_at: '2026-12-27T16:00:00.123456+00:00', queued_at: '2026-12-27T16:00:00+00:00',
  device: null, not_before: null,
}

describe('createSupabaseQueue', () => {
  it('claim devuelve la orden y la ficha', async () => {
    const { client, calls } = fakeClient({ data: [row] })
    expect(await createSupabaseQueue(client).claim('pc', ['claude'])).toEqual({
      claimToken: id(2),
      order: {
        id: id(1), type: 'trabajo', request: 'x', project: null, needs: ['claude'], status: 'en_curso',
        claimedBy: 'pc', effectStarted: false, result: null, createdAt: '2026-12-27T16:00:00.123Z',
        device: null, notBefore: null,
      },
    })
    expect(calls).toEqual([{ fn: 'claim_order', args: { p_device: 'pc', p_capabilities: ['claude'] } }])
  })

  it('claim sin órdenes devuelve null', async () => {
    expect(await createSupabaseQueue(fakeClient({ data: [] }).client).claim('pc', [])).toBeNull()
  })

  it('claim con una respuesta rara falla', async () => {
    await expect(createSupabaseQueue(fakeClient({ data: [{ id: 1 }] }).client).claim('pc', [])).rejects.toThrow(QueueError)
  })

  it('lee órdenes sin pedir la ficha y aprobaciones pendientes', async () => {
    const { client, selected } = fakeClient({}, {
      orders: [{ ...row, claim_token: undefined }, { basura: true }],
      approvals: [{
        id: id(3), order_id: id(1), action: 'a', preview: { b: 1 }, payload_hash: 'a'.repeat(64), status: 'pendiente',
      }],
    })
    const queue = createSupabaseQueue(client)
    const orders = await queue.orders()
    expect(orders.every((each) => each.id === id(1))).toBe(true)
    expect(orders).not.toHaveLength(0)
    expect(await queue.approvals()).toMatchObject([{ orderId: id(1), payloadHash: 'a'.repeat(64), preview: { b: 1 } }])
    const columns = selected.map((each) => each.columns).join()
    expect(columns).not.toContain('claim_token')
    expect(columns).not.toContain('*')
  })

  it.each([
    ['KA001', 400, 'estado', 'otro'],
    ['KA002', 400, 'reserva', 'otro'],
    ['KA003', 400, 'aprobacion', 'otro'],
    ['P0002', 400, 'no_existe', 'otro'],
    ['22023', 400, null, 'invalido'],
    ['42501', 403, null, 'sin_sesion'],
    ['', 0, null, 'sin_conexion'],
  ])('traduce el error %s', async (code, status, rejection, reason) => {
    const { client } = fakeClient({ error: { code, message: 'm' }, status })
    await expect(createSupabaseQueue(client).confirm(id(1))).rejects.toMatchObject({ rejection, reason, message: 'm' })
  })

  it('cancel devuelve si ya había efectos y rechaza otra respuesta', async () => {
    expect(await createSupabaseQueue(fakeClient({ data: true }).client).cancel(id(1))).toBe(true)
    expect(await createSupabaseQueue(fakeClient({ data: false }).client).cancel(id(1))).toBe(false)
    await expect(createSupabaseQueue(fakeClient({ data: null }).client).cancel(id(1))).rejects.toThrow(QueueError)
  })

  it('lee el equipo y la espera', async () => {
    const waiting = { ...row, status: 'en_cola', device: 'mac', not_before: '2026-12-27T16:30:00.5+00:00' }
    const [order] = await createSupabaseQueue(fakeClient({}, { orders: [waiting] }).client).orders()
    expect(order).toMatchObject({ device: 'mac', notBefore: '2026-12-27T16:30:00.500Z' })
  })

  it('manda el equipo al crear', async () => {
    const { client, calls } = fakeClient({})
    await createSupabaseQueue(client).create(
      createOrder({ type: 'trabajo', request: 'x' }, { id: id(1), createdAt: '2026-12-27T16:00:00.000Z', from: 'telefono' }),
    )
    expect(calls[0]?.args).toMatchObject({ p_device: 'mac' })
  })

  it('release devuelve el estado y rechaza otra respuesta', async () => {
    const { client, calls } = fakeClient({ data: 'en_cola' })
    expect(await createSupabaseQueue(client).release(id(1), id(2), 1800)).toBe('en_cola')
    expect(calls).toEqual([{ fn: 'release_order', args: { p_id: id(1), p_claim_token: id(2), p_delay_seconds: 1800 } }])
    expect(await createSupabaseQueue(fakeClient({ data: 'por_revisar' }).client).release(id(1), id(2), 0)).toBe('por_revisar')
    await expect(createSupabaseQueue(fakeClient({ data: null }).client).release(id(1), id(2), 0)).rejects.toThrow(QueueError)
  })

  it('approvalsFor pide todas las de una orden, en orden de creación', async () => {
    const used = { id: id(3), order_id: id(1), action: 'a', preview: {}, payload_hash: 'a'.repeat(64), status: 'usada' }
    const { client, selected } = fakeClient({}, { approvals: [used] })
    expect(await createSupabaseQueue(client).approvalsFor(id(1))).toMatchObject([{ id: id(3), status: 'usada' }])
    expect(selected).toMatchObject([{
      table: 'approvals', orderId: id(1), ascending: true, status: ['pendiente', 'aprobada', 'rechazada', 'usada'],
    }])
  })

  it('cada operación llama a su función', async () => {
    const { client, calls } = fakeClient({ data: false })
    const queue = createSupabaseQueue(client)
    await queue.create(order(1))
    await queue.confirm(id(1))
    await queue.cancel(id(1))
    await queue.renew(id(1), id(2))
    await queue.requestApproval({ id: id(3), orderId: id(1), claimToken: id(2), action: 'a', preview: {}, payloadHash: 'h' })
    await queue.resolveApproval(id(3), true)
    await queue.useApproval(id(3), id(2), 'h')
    await queue.finish(id(1), id(2), 'hecha', 'ok')
    expect(calls.map((call) => call.fn)).toEqual([
      'create_order', 'confirm_order', 'cancel_order', 'renew_order', 'request_approval', 'resolve_approval',
      'use_approval', 'finish_order',
    ])
  })

  it('la prueba de la clave viaja solo si la hay, y vuelve en approvalsFor', async () => {
    const proof = 'b'.repeat(64)
    const signed = { id: id(3), order_id: id(1), action: 'a', preview: {}, payload_hash: 'a'.repeat(64), status: 'aprobada', proof }
    const { client, calls, selected } = fakeClient({}, { approvals: [signed, { ...signed, proof: null }] })
    const queue = createSupabaseQueue(client)
    await queue.resolveApproval(id(3), true)
    await queue.resolveApproval(id(3), true, proof)
    expect(calls.map((call) => call.args)).toEqual([
      { p_id: id(3), p_approve: true },
      { p_id: id(3), p_approve: true, p_proof: proof },
    ])
    expect((await queue.approvalsFor(id(1))).map((each) => each.proof)).toEqual([proof, null])
    await queue.approvals()
    expect(selected.map((each) => each.columns.split(',').includes('proof'))).toEqual([true, false])
  })
})
