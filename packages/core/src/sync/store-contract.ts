import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecord, editRecord, type AnyRec, type Kind } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import { mergeRecord } from '../record/merge.js'
import type { Remote } from './remote.js'
import type { Store } from './store.js'
import { createSync } from './sync.js'

const CREATED = '2026-12-27T16:00:00.000Z'

function setup(device = 'pc', start = 1000) {
  let now = start
  const clock = createClock(device, () => (now += 10))
  const make = (id: string, fields: Record<string, unknown> = { title: id }, kind: Kind = 'task'): AnyRec =>
    createRecord(kind, id, fields, clock, CREATED)
  return { clock, make }
}

const ids = (records: AnyRec[]) => records.map((record) => record.id).sort()

/** Lo que hace un equipo con el reloj atrasado. `disk` da un almacén; abrirlo otra vez lee los mismos datos. */
export function runClockContract(disk: () => () => Promise<Store>): void {
  describe('reloj atrasado', () => {
    const BACK = 30 * 86_400_000
    const real = Date.now.bind(Date)
    afterEach(() => vi.restoreAllMocks())
    const setBack = () => void vi.spyOn(Date, 'now').mockImplementation(() => real() - BACK)

    /** La nube: fusiona como `push_records` y da la hora buena. */
    function cloud() {
      const rows = new Map<string, { record: AnyRec; seq: number }>()
      let seq = 0
      const put = (incoming: AnyRec) => {
        const stored = rows.get(incoming.id)?.record
        rows.set(incoming.id, { record: stored ? mergeRecord(stored, incoming) : incoming, seq: ++seq })
      }
      const remote: Remote = {
        now: async () => real(),
        push: async (records) => records.forEach(put),
        async pull(after) {
          const page = [...rows.values()].filter((row) => row.seq > after).sort((a, b) => a.seq - b.seq)
          return { records: page.map((row) => row.record), cursor: page.at(-1)?.seq ?? after }
        },
      }
      return { remote, put, title: (id: string) => rows.get(id)?.record.fields.title }
    }

    /** Arranca como las apps: el reloj parte de lo guardado. */
    async function device(open: () => Promise<Store>, remote: Remote) {
      const store = await open()
      const clock = createClock('pc', () => Date.now(), (await store.lastStamp()) ?? undefined)
      clock.seeServerTime(await store.serverTime())
      const sync = createSync(store, remote, clock)
      const create = async (id: string) => {
        const record: AnyRec = createRecord('task', id, { title: 'uno' }, clock, CREATED)
        await store.saveLocal(record)
        return record
      }
      const rename = (record: AnyRec, title: string) => store.saveLocal(editRecord(record, { title }, clock))
      return { store, sync, create, rename }
    }

    it('lo pendiente sellado hoy gana aunque el reloj quede 30 días atrás', async () => {
      const server = cloud()
      const pc = await device(disk(), server.remote)
      const record = await pc.create('a')
      await pc.sync.syncNow()
      await pc.rename(record, 'dos')
      setBack()
      expect(await pc.sync.syncNow()).toBe('al_dia')
      expect(await pc.store.pending(10)).toEqual([])
      expect(server.title('a')).toBe('dos')
    })

    it('una edición sin red con el reloj atrasado, tras reabrir, gana en la nube', async () => {
      const server = cloud()
      const open = disk()
      const first = await device(open, server.remote)
      await first.create('a')
      await first.sync.syncNow()
      setBack()
      const again = await device(open, server.remote)
      const [record] = await again.store.list('task')
      if (record) await again.rename(record, 'tres')
      await again.sync.syncNow()
      expect(server.title('a')).toBe('tres')
      expect((await again.store.list('task'))[0]?.fields.title).toBe('tres')
    })

    it('no aparta lo de los demás', async () => {
      const server = cloud()
      const theirs = setup('mac', real()).make('b')
      server.put(theirs)
      setBack()
      const pc = await device(disk(), server.remote)
      await pc.sync.syncNow()
      expect(await pc.store.list('task')).toEqual([theirs])
      expect((await pc.store.aside()).remote).toEqual([])
    })

    it('guarda la mayor hora de servidor vista, también tras reabrir', async () => {
      const open = disk()
      const store = await open()
      expect(await store.serverTime()).toBe(0)
      await store.seeServerTime(5000)
      await store.seeServerTime(3000)
      expect(await (await open()).serverTime()).toBe(5000)
    })
  })
}

/** Lo que debe cumplir cualquier `Store`: memoria, SQLite y, más adelante, Android. */
export function runStoreContract(makeStore: () => Promise<Store>): void {
  describe('contrato de Store', () => {
    it('empieza vacío', async () => {
      const store = await makeStore()
      expect(await store.list('task')).toEqual([])
      expect(await store.pending(10)).toEqual([])
      expect(await store.aside()).toEqual({ remote: [], local: [] })
      expect(await store.cursor()).toBe(0)
      expect(await store.lastStamp()).toBeNull()
    })

    it('saveLocal guarda y deja pendiente; list separa por kind', async () => {
      const store = await makeStore()
      const { make } = setup()
      const task = make('a')
      const event = make('a', { title: 'evento' }, 'event')
      await store.saveLocal(task)
      await store.saveLocal(event)
      expect(await store.list('task')).toEqual([task])
      expect(await store.list('event')).toEqual([event])
      expect(await store.pending(10)).toHaveLength(2)
      expect(await store.pending(1)).toHaveLength(1)
    })

    it('saveLocal fusiona: una copia vieja no pisa lo más nuevo', async () => {
      const store = await makeStore()
      const { clock, make } = setup()
      const origin = make('a', { title: 'uno', notes: '' })
      await store.saveLocal(origin)
      await store.applyRemote([editRecord(origin, { title: 'dos' }, clock)], 1)
      await store.saveLocal(editRecord(origin, { notes: 'mías' }, clock))
      expect((await store.list('task'))[0]?.fields).toEqual({ title: 'dos', notes: 'mías' })
    })

    it('markSent limpia lo pendiente solo si los sellos siguen iguales', async () => {
      const store = await makeStore()
      const { clock, make } = setup()
      const a = make('a')
      const b = make('b')
      await store.saveLocal(a)
      await store.saveLocal(b)
      await store.saveLocal(editRecord(b, { title: 'otro' }, clock))
      await store.markSent([a, b])
      expect(ids(await store.pending(10))).toEqual(['b'])
      expect(ids(await store.list('task'))).toEqual(['a', 'b'])
    })

    it('setAside saca de los pendientes sin borrar; editarlo lo devuelve', async () => {
      const store = await makeStore()
      const { clock, make } = setup()
      const a = make('a')
      await store.saveLocal(a)
      await store.setAside([a])
      expect(await store.pending(10)).toEqual([])
      expect(await store.list('task')).toEqual([a])
      expect((await store.aside()).local).toEqual([a])

      const edited = editRecord(a, { title: 'corregido' }, clock)
      await store.saveLocal(edited)
      expect(ids(await store.pending(10))).toEqual(['a'])
      expect((await store.aside()).local).toEqual([])
      await store.setAside([a])
      expect(ids(await store.pending(10))).toEqual(['a'])
    })

    it('applyRemote fusiona, avanza el cursor sin retroceder y no deja pendiente', async () => {
      const store = await makeStore()
      const { make } = setup('telefono')
      await store.applyRemote([make('r')], 7)
      expect(ids(await store.list('task'))).toEqual(['r'])
      expect(await store.pending(10)).toEqual([])
      expect(await store.cursor()).toBe(7)
      await store.applyRemote([], 3)
      expect(await store.cursor()).toBe(7)
    })

    it('applyRemote conserva la marca de los cambios locales aún sin enviar', async () => {
      const store = await makeStore()
      const { clock, make } = setup()
      const origin = make('a', { title: 'uno', notes: '' })
      await store.saveLocal(editRecord(origin, { notes: 'mías' }, clock))
      await store.applyRemote([editRecord(origin, { title: 'dos' }, clock)], 1)
      const [pending] = await store.pending(10)
      expect(pending?.fields).toEqual({ title: 'dos', notes: 'mías' })
    })

    it('guarda crudo lo apartado, sin repetirlo, hasta que llega una versión buena', async () => {
      const store = await makeStore()
      const { make } = setup()
      const future = { kind: 'futuro', id: 'x', fields: { a: 1 } }
      await store.applyRemote([], 2, [future, 'basura'])
      await store.applyRemote([], 3, [{ ...future, fields: { a: 2 } }, 'basura'])
      expect((await store.aside()).remote).toHaveLength(2)
      expect((await store.aside()).remote).toContainEqual({ ...future, fields: { a: 2 } })
      expect(await store.cursor()).toBe(3)

      await store.applyRemote([], 4, [{ kind: 'task', id: 'y', fields: 'mal' }])
      await store.applyRemote([make('y')], 5)
      expect((await store.aside()).remote).toHaveLength(2)
    })

    it('si applyRemote falla a medias no cambia nada', async () => {
      const store = await makeStore()
      const { make } = setup()
      // Un BigInt no se puede serializar.
      const broken = make('mala', { title: 1n })
      await expect(store.applyRemote([make('buena'), broken], 9, ['basura'])).rejects.toThrow()
      expect(await store.list('task')).toEqual([])
      expect(await store.cursor()).toBe(0)
      expect((await store.aside()).remote).toEqual([])
    })

    it('lastStamp es el mayor sello guardado: local, remoto o apartado', async () => {
      const store = await makeStore()
      const local = setup('pc', 1000).make('a')
      const remote = setup('telefono', 5000).make('b')
      const future = setup('mac', 9000).make('c')
      await store.saveLocal(local)
      expect(await store.lastStamp()).toBe(local.stamps.title)
      await store.applyRemote([remote], 1)
      expect(await store.lastStamp()).toBe(remote.stamps.title)
      await store.applyRemote([], 2, [{ ...future, kind: 'futuro' }])
      expect(await store.lastStamp()).toBe(future.stamps.title)
    })

    it('lastStamp ignora los sellos a más de 24 h en el futuro', async () => {
      const store = await makeStore()
      const normal = setup('pc', Date.now() - 1000).make('a')
      const ahead = (device: string) => setup(device, Date.now() + 25 * 3_600_000).make(device)
      await store.saveLocal(normal)
      await store.saveLocal(ahead('pc'))
      await store.applyRemote([ahead('mac')], 1)
      await store.applyRemote([], 2, [{ ...ahead('telefono'), kind: 'futuro' }])
      expect(await store.lastStamp()).toBe(normal.stamps.title)
    })

    it('un cambio local no se pierde ante un sello adelantado ya guardado', async () => {
      const store = await makeStore()
      const stuck = setup('pc', Date.now() + 365 * 86_400_000).make('a', { title: 'uno', notes: 'n' })
      await store.saveLocal(stuck)
      await store.markSent([stuck])
      const clock = createClock('pc', Date.now)
      await store.saveLocal(editRecord(stuck, { title: 'dos' }, clock))
      const [pending] = await store.pending(10)
      expect(pending?.fields).toEqual({ title: 'dos', notes: 'n' })
      expect(pending?.stamps.title).toBe(clock.last())
    })

    it('devuelve copias y conserva caracteres raros', async () => {
      const store = await makeStore()
      const { make } = setup()
      const odd = make('id\u0000\ud800', { title: 'a\u0000b\udc00', 'clave\u0000': 'ñ😀' })
      await store.saveLocal(odd)
      const [read] = await store.list('task')
      expect(read).toEqual(odd)
      if (read) read.fields.title = 'cambiado'
      expect(await store.list('task')).toEqual([odd])
    })
  })
}
