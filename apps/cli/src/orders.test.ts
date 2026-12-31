import { createMemoryOutbox, type Approval, type Device, type Order, type OrderQueue } from '@kairo/core'
import { createProjectWork, createSqliteStore, type Job, type SqliteStore } from '@kairo/agent'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createOrderCommands } from './orders.js'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const NOT_HERE = 'Esta orden no se pidió en este equipo: no leí nada.'

let base: string
let store: SqliteStore

beforeEach(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-pedido-')))
  mkdirSync(join(base, 'proyectos', 'juguete'), { recursive: true })
  writeFileSync(join(base, 'proyectos', 'juguete', 'a.js'), '\n')
  store = createSqliteStore(join(base, 'kairo.sqlite'))
  await store.local.set('carpetas', JSON.stringify([join(base, 'proyectos')]))
})
afterEach(() => {
  store.close()
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
})

/** La orden tal como queda en la bandeja al pedirla desde la CLI. */
async function ask(device: Device) {
  const outbox = createMemoryOutbox()
  const commands = createOrderCommands({
    device, local: store.local, outbox, sha256, now: () => new Date(), newId: () => randomUUID(), syncLater: () => {},
    remote: async () => 'sin nube',
  })
  await commands.execute('@juguete node a.js')
  const [order] = await outbox.pending()
  if (!order) throw new Error('No quedó anotada')
  return order
}

/** Lo que devolvería la base al ejecutor. */
async function run(order: Partial<Order>) {
  const asked: unknown[] = []
  const job: Job = {
    order: order as Order,
    approvals: [] as Approval[],
    signal: new AbortController().signal,
    async requestApproval(request) {
      asked.push(request)
      return 'a1'
    },
    withApproval: async () => {
      throw new Error('Sin aprobación no hay efecto.')
    },
  }
  const work = createProjectWork({
    local: store.local, sha256, dataFolder: join(base, 'datos'), history: { add: () => {} }, tempDir: base,
    run: async () => {
      throw new Error('Un comando no llama a Claude.')
    },
  })
  return { outcome: await work.execute(job), asked }
}

/** El «sí» a volver a ponerla en cola. */
async function retry(order: Pick<Order, 'id'>) {
  const confirmed: string[] = []
  const commands = createOrderCommands({
    device: 'pc', local: store.local, outbox: createMemoryOutbox(), sha256, now: () => new Date(), newId: () => randomUUID(),
    syncLater: () => {},
    remote: async () => ({ confirm: async (id: string) => void confirmed.push(id) }) as unknown as OrderQueue,
  })
  await commands.answer({ kind: 'reintentar', orderId: order.id }, 'sí')
  expect(confirmed).toEqual([order.id])
}

describe('órdenes pedidas en este equipo', () => {
  it('tras el «sí» a repetirla se prepara una vez más', async () => {
    const order = await ask('pc')
    await run(order)
    await retry(order)
    expect((await run(order)).outcome).toEqual({ kind: 'espera_aprobacion' })
    expect((await run(order)).outcome).toMatchObject({ status: 'fallida' })
  })

  it('confirmar una que no se pidió aquí no la anota', async () => {
    const order = await ask('telefono')
    await retry(order)
    expect((await run(order)).outcome).toMatchObject({ status: 'fallida', result: NOT_HERE })
  })

  it('la creada aquí se puede preparar, también tras reiniciar', async () => {
    const order = await ask('pc')
    store.close()
    store = createSqliteStore(join(base, 'kairo.sqlite'))
    const { outcome, asked } = await run(order)
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(asked).toHaveLength(1)
  })

  it('con el mismo id y otro pedido u otro proyecto se niega', async () => {
    const order = await ask('pc')
    for (const patch of [{ request: '/ejecutar node b.js' }, { project: null }, { project: 'otro' }]) {
      const { outcome, asked } = await run({ ...order, ...patch })
      expect(outcome).toMatchObject({ status: 'fallida', result: NOT_HERE })
      expect(asked).toEqual([])
    }
  })

  it('la que ejecutará otro equipo no queda anotada aquí', async () => {
    const order = await ask('telefono')
    expect(order.device).toBe('mac')
    expect((await run(order)).outcome).toMatchObject({ status: 'fallida', result: NOT_HERE })
  })
})
