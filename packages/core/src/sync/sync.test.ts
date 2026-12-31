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
    // Sin hora: las pruebas usan relojes pequeños de mentira.
    now: async () => 0,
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
  now: () => Promise.reject(new RemoteError(reason)),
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

describe('sellos con fecha adelantada', () => {
  const HOUR = 3_600_000

  /** Un equipo con la hora movida `skew` respecto a la real; se puede corregir. */
  function skewed(name: string, remote: Remote, skew = 0, store: Store = createMemoryStore()) {
    const hours = { skew }
    const clock = createClock(name, () => Date.now() + hours.skew)
    const sync = createSync(store, remote, clock)
    const add = async (id: string) => {
      const record: AnyRec = createRecord('task', id, { title: id }, clock, CREATED)
      await store.saveLocal(record)
      return record
    }
    return { store, clock, sync, add, hours }
  }

  /** Como `push_records`: nada a más de 24 h de la hora del servidor. */
  function strict() {
    const server = createServer()
    const push: Remote['push'] = async (records) => {
      const limit = String(Date.now() + 24 * HOUR).padStart(15, '0')
      const ahead = records.some((record) => Object.values(record.stamps).some((stamp) => stamp.slice(0, 15) > limit))
      if (ahead) throw new RemoteError('reloj')
      await server.remote.push(records)
    }
    return { ...server, remote: { ...server.remote, push, now: async () => Date.now() } }
  }

  it('lo descargado del futuro se aparta sin mover el reloj y se recupera cuando deja de serlo', async () => {
    const server = createServer()
    const stamp = '999999999999999-999999-x'
    const bad = { kind: 'task', id: 'mala', createdAt: CREATED, fields: { title: 'mala' }, stamps: { title: stamp } }
    server.put('task/mala', bad)
    const later = await skewed('mac', server.remote, 25 * HOUR).add('luego')
    server.put('task/luego', later)
    const pc = skewed('pc', server.remote)
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(await pc.store.list('task')).toEqual([])
    expect((await pc.store.aside()).remote).toEqual([bad, later])
    expect(() => pc.clock.tick()).not.toThrow()
    expect(pc.clock.last() < String(later.stamps.title)).toBe(true)

    pc.hours.skew = 2 * HOUR
    await pc.sync.syncNow()
    expect(await pc.store.list('task')).toEqual([later])
    expect((await pc.store.aside()).remote).toEqual([bad])
  })

  it('el rechazo por hora adelantada no aparta nada', async () => {
    const server = strict()
    const pc = skewed('pc', server.remote, 48 * HOUR)
    await pc.add('a')
    await pc.add('b')
    expect(await pc.sync.syncNow()).toBe('reloj')
    expect(await pc.store.pending(10)).toHaveLength(2)
    expect((await pc.store.aside()).local).toEqual([])
  })

  it('al corregir la hora, lo pendiente se vuelve a sellar y se envía', async () => {
    const server = strict()
    const pc = skewed('pc', server.remote, 48 * HOUR)
    await pc.add('a')
    await pc.sync.syncNow()
    pc.hours.skew = 0
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(await pc.store.pending(10)).toEqual([])
    const sent = server.rows.get('task/a')?.record as AnyRec
    expect(sent.fields).toEqual({ title: 'a' })
    expect(String(sent.stamps.title) <= pc.clock.last()).toBe(true)
    expect(Number(String(sent.stamps.title).slice(0, 15))).toBeLessThanOrEqual(Date.now())
  })

  it('sin la hora del servidor no resella ni envía', async () => {
    const server = strict()
    const pc = skewed('pc', { ...server.remote, now: () => Promise.reject(new RemoteError('sin_conexion')) })
    pc.hours.skew = 48 * HOUR
    const record = await pc.add('a')
    pc.hours.skew = 0
    expect(await pc.sync.syncNow()).toBe('sin_conexion')
    expect(await pc.store.pending(10)).toEqual([record])
  })

  it('resella con un solo sello y no pisa una edición hecha mientras tanto', async () => {
    const server = strict()
    const memory = createMemoryStore()
    let during: (() => Promise<void>) | null = null
    const store: Store = {
      ...memory,
      async saveLocal(record) {
        await memory.saveLocal(record)
        const edit = during
        during = null
        await edit?.()
      },
    }
    const pc = skewed('pc', server.remote, 48 * HOUR, store)
    await pc.add('a')
    const b = await pc.add('b')
    pc.hours.skew = 0
    during = () => memory.saveLocal(editRecord(b, { title: 'editada' }, pc.clock))
    await pc.sync.syncNow()
    expect((server.rows.get('task/b')?.record as AnyRec).fields.title).toBe('editada')
    const c = await pc.add('c')
    expect(c.stamps.title).toBeDefined()
  })

  it('con la nube llena sigue descargando y enviando órdenes, sin apartar nada', async () => {
    const server = createServer()
    server.put('task/ajena', await device('mac', server.remote).add('ajena'))
    let flushed = 0
    const store = createMemoryStore()
    const clock = createClock('pc', () => 1000)
    const push = () => Promise.reject(new RemoteError('lleno'))
    const sync = createSync(store, { ...server.remote, push }, clock, async () => void (flushed += 1))
    await store.saveLocal(createRecord('task', 'mia', { title: 'mía' }, clock, CREATED))
    expect(await sync.syncNow()).toBe('lleno')
    expect((await store.list('task')).map((record) => record.id).sort()).toEqual(['ajena', 'mia'])
    expect(flushed).toBe(1)
    expect(await store.pending(10)).toHaveLength(1)
    expect((await store.aside()).local).toEqual([])
  })

  it('un envío de más de 2 MB se parte, y solo se aparta el registro demasiado grande', async () => {
    const server = createServer()
    const bytes = (value: unknown) => JSON.stringify(value).length
    const push: Remote['push'] = async (records) => {
      const tooBig = bytes(records) > 2_097_152 || records.some((record) => bytes(record) > 262_144)
      if (tooBig) throw new RemoteError('invalido')
      await server.remote.push(records)
    }
    const pc = device('pc', { ...server.remote, push })
    for (let n = 0; n < 40; n += 1) await pc.add(`n${n}`, { notes: 'x'.repeat(100_000) })
    await pc.add('enorme', { notes: 'x'.repeat(300_000) })
    expect(await pc.sync.syncNow()).toBe('al_dia')
    expect(server.rows.size).toBe(40)
    expect((await pc.store.aside()).local.map((record) => record.id)).toEqual(['enorme'])
  })
})
