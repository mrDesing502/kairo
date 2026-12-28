import { describe, expect, it } from 'vitest'
import { mergeRecord } from '../record/merge.js'
import { createRecord, editRecord, type AnyRec } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import { createMemoryStore } from './memory-store.js'
import { RemoteError, type Remote, type RemoteErrorReason } from './remote.js'
import type { Store } from './store.js'
import { createSync } from './sync.js'

const CREATED = '2026-12-27T16:00:00.000Z'
const PAGE = 200

/** Servidor de mentira: fusiona como `push_records` y entrega por `seq`. */
function createServer() {
  const rows = new Map<string, { record: unknown; seq: number }>()
  const pushes: AnyRec[][] = []
  let seq = 0
  const put = (key: string, record: unknown) => rows.set(key, { record, seq: ++seq })
  const remote: Remote = {
    async push(records) {
      pushes.push(records)
      for (const incoming of records) {
        const key = `${incoming.kind}/${incoming.id}`
        const stored = rows.get(key)?.record as AnyRec | undefined
        put(key, stored ? mergeRecord(stored, incoming) : incoming)
      }
    },
    async pull(after) {
      const page = [...rows.values()]
        .filter((row) => row.seq > after)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, PAGE)
      return { records: page.map((row) => row.record), cursor: page.at(-1)?.seq ?? after }
    },
  }
  return { remote, rows, pushes, put }
}

function device(name: string, remote: Remote, start = 1000, store: Store = createMemoryStore()) {
  let now = start
  const clock = createClock(name, () => (now += 10))
  const sync = createSync(store, remote, clock)
  const add = async (id: string, fields: Record<string, unknown> = { title: id }) => {
    const record: AnyRec = createRecord('task', id, fields, clock, CREATED)
    await store.saveLocal(record)
    return record
  }
  const edit = async (record: AnyRec, patch: Record<string, unknown>) => {
    const next = editRecord(record, patch, clock)
    await store.saveLocal(next)
    return next
  }
  return { store, clock, sync, add, edit }
}

const fail = (reason: RemoteErrorReason): Remote => ({
  push: () => Promise.reject(new RemoteError(reason)),
  pull: () => Promise.reject(new RemoteError(reason)),
})

const sorted = async (store: Store) => (await store.list('task')).sort((a, b) => (a.id < b.id ? -1 : 1))

describe('createSync', () => {
  it('dos equipos que crean y editan sin conexión quedan idénticos', async () => {
    const server = createServer()
    const pc = device('pc', server.remote)
    const phone = device('telefono', server.remote)
    const shared = await pc.add('compartida', { title: 'uno', notes: '' })
    await pc.sync.syncNow()
    await phone.sync.syncNow()

    await pc.edit(shared, { title: 'desde la PC' })
    await phone.edit(shared, { notes: 'desde el teléfono' })
    await pc.add('solo-pc')
    await phone.add('solo-tel')

    await pc.sync.syncNow()
    await phone.sync.syncNow()
    await pc.sync.syncNow()

    expect(await sorted(pc.store)).toEqual(await sorted(phone.store))
    expect((await sorted(pc.store))[0]?.fields).toEqual({ title: 'desde la PC', notes: 'desde el teléfono' })
    expect(await pc.store.list('task')).toHaveLength(3)
    expect(pc.sync.state()).toBe('al_dia')
  })

  it('si se pierde la respuesta de push, al reintentar hay una sola copia', async () => {
    const server = createServer()
    let lost = true
    const pc = device('pc', {
      ...server.remote,
      async push(records) {
        await server.remote.push(records)
        if (lost) {
          lost = false
          throw new RemoteError('sin_conexion')
        }
      },
    })
    await pc.add('a')
    expect(await pc.sync.syncNow()).toBe('sin_conexion')
    expect(await pc.store.pending(10)).toHaveLength(1)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.rows.size).toBe(1)
    expect(await pc.store.list('task')).toHaveLength(1)
    expect(await pc.store.pending(10)).toEqual([])
  })

  it('si falla antes de markSent, al reintentar hay una sola copia', async () => {
    const server = createServer()
    const memory = createMemoryStore()
    let broken = true
    const pc = device('pc', server.remote, 1000, {
      ...memory,
      async markSent(sent) {
        if (broken) {
          broken = false
          throw new Error('disco lleno')
        }
        await memory.markSent(sent)
      },
    })
    await pc.add('a')
    expect(await pc.sync.syncNow()).toBe('error')
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.rows.size).toBe(1)
    expect(await pc.store.pending(10)).toEqual([])
  })

  it('lo editado durante el envío sigue pendiente', async () => {
    const server = createServer()
    let during: (() => Promise<unknown>) | null = null
    let pushes = 0
    const pc = device('pc', {
      ...server.remote,
      async push(records) {
        if (++pushes > 1) throw new RemoteError('sin_conexion')
        await server.remote.push(records)
        await during?.()
      },
    })
    const record = await pc.add('a')
    during = () => pc.edit(record, { title: 'cambiado en el camino' })
    await pc.sync.syncNow()
    expect((await pc.store.pending(10))[0]?.fields.title).toBe('cambiado en el camino')
  })

  it('450 pendientes salen en 3 lotes y 450 remotos se descargan completos', async () => {
    const server = createServer()
    const pc = device('pc', server.remote)
    for (let n = 0; n < 450; n += 1) await pc.add(`t${n}`)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.pushes.map((batch) => batch.length)).toEqual([200, 200, 50])
    expect(await pc.store.pending(500)).toEqual([])

    const phone = device('telefono', server.remote)
    expect(await phone.sync.syncNow()).toBe('al_dia')
    expect(await phone.store.list('task')).toHaveLength(450)
    expect(await phone.store.cursor()).toBe(450)
  })

  it('aparta lo remoto inválido o de un kind futuro sin frenar a los demás', async () => {
    const server = createServer()
    const good = await device('mac', server.remote).add('buena')
    server.put('futuro/x', { ...good, kind: 'futuro', id: 'x' })
    server.put('task/rota', { kind: 'task', id: 'rota' })
    server.put('task/buena', good)
    const pc = device('pc', server.remote)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect((await pc.store.list('task')).map((r) => r.id)).toEqual(['buena'])
    expect((await pc.store.aside()).remote).toHaveLength(2)
    expect(await pc.store.cursor()).toBe(3)
  })

  it('reintenta lo apartado cuando ya se puede leer', async () => {
    const server = createServer()
    const pc = device('pc', server.remote)
    const good = await device('mac', server.remote).add('antes-rara')
    // Como si una versión anterior de la app lo hubiera apartado.
    await pc.store.applyRemote([], 0, [good])
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(await pc.store.list('task')).toEqual([good])
    expect((await pc.store.aside()).remote).toEqual([])
    expect(await pc.store.pending(10)).toEqual([])
  })

  it('el reloj supera a todos los sellos remotos, también a los apartados', async () => {
    const server = createServer()
    const ahead = await device('mac', server.remote, 900_000).add('adelantada')
    const further = await device('mac', server.remote, 950_000).add('mas')
    server.put('task/adelantada', ahead)
    server.put('futuro/mas', { ...further, kind: 'futuro' })
    const pc = device('pc', server.remote)
    await pc.sync.syncNow()
    const stamp = pc.clock.tick()
    expect(stamp > (further.stamps.title ?? '')).toBe(true)
  })

  it.each([
    ['nulo', 'a\u0000b'],
    ['sustituto suelto', 'a\ud800'],
    ['nulo dentro de una lista', ['ok', { x: '\u0000' }]],
    ['nulo en una clave', { 'k\u0000': 1 }],
  ])('aparta antes de enviar un registro local con %s', async (_name, value) => {
    const server = createServer()
    const pc = device('pc', server.remote)
    const bad = await pc.add('mala', { title: value })
    await pc.add('buena', { title: 'emoji 😀' })
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect([...server.rows.keys()]).toEqual(['task/buena'])
    expect(await pc.store.pending(10)).toEqual([])
    expect((await pc.store.aside()).local).toEqual([bad])
    expect(await pc.store.list('task')).toHaveLength(2)

    await pc.edit(bad, { title: 'arreglada' })
    await pc.sync.syncNow()
    expect(server.rows.size).toBe(2)
  })

  it('aparta un registro local con sobre inválido', async () => {
    const server = createServer()
    const pc = device('pc', server.remote)
    await pc.add('x'.repeat(201))
    await pc.add('buena')
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.rows.size).toBe(1)
    expect((await pc.store.aside()).local).toHaveLength(1)
  })

  it('si el servidor rechaza un lote, lo divide hasta apartar solo al culpable', async () => {
    const server = createServer()
    let calls = 0
    const pc = device('pc', {
      ...server.remote,
      async push(records) {
        calls += 1
        if (records.some((r) => r.id === 't37')) throw new RemoteError('invalido')
        await server.remote.push(records)
      },
    })
    for (let n = 0; n < 100; n += 1) await pc.add(`t${n}`)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.rows.size).toBe(99)
    expect((await pc.store.aside()).local.map((r) => r.id)).toEqual(['t37'])
    expect(calls).toBeLessThan(20)
  })

  it('si el servidor lo rechaza todo, termina', async () => {
    const server = createServer()
    const pc = device('pc', { ...server.remote, push: () => Promise.reject(new RemoteError('invalido')) })
    for (let n = 0; n < 5; n += 1) await pc.add(`t${n}`)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect((await pc.store.aside()).local).toHaveLength(5)
  })

  it('no se queda en un bucle si el almacén no limpia lo enviado', async () => {
    const server = createServer()
    const memory = createMemoryStore()
    const pc = device('pc', server.remote, 1000, { ...memory, markSent: async () => {} })
    await pc.add('a')
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.pushes).toHaveLength(1)
  })

  it.each([
    ['sin_conexion', 'sin_conexion'],
    ['sin_sesion', 'sin_sesion'],
    ['pausado', 'pausado'],
    ['invalido', 'error'],
    ['otro', 'error'],
  ] as const)('traduce %s al estado %s sin lanzar', async (reason, state) => {
    const pc = device('pc', fail(reason))
    expect(await pc.sync.syncNow()).toBe(state)
    expect(pc.sync.state()).toBe(state)
  })

  it('con la sesión vencida, saveLocal sigue funcionando', async () => {
    const pc = device('pc', fail('sin_sesion'))
    await pc.add('a')
    expect(await pc.sync.syncNow()).toBe('sin_sesion')
    await pc.add('b')
    expect(await pc.store.pending(10)).toHaveLength(2)
  })

  it('dos syncNow simultáneos comparten una ejecución', async () => {
    const server = createServer()
    const pc = device('pc', server.remote)
    await pc.add('a')
    const first = pc.sync.syncNow()
    const second = pc.sync.syncNow()
    expect(second).toBe(first)
    expect(pc.sync.state()).toBe('sincronizando')
    await first
    expect(server.pushes).toHaveLength(1)
    expect(pc.sync.syncNow()).not.toBe(first)
  })
})
