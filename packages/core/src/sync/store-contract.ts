import { describe, expect, it } from 'vitest'
import { createRecord, editRecord, type AnyRec, type Kind } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import type { Store } from './store.js'

const CREATED = '2026-12-27T16:00:00.000Z'

function setup(device = 'pc', start = 1000) {
  let now = start
  const clock = createClock(device, () => (now += 10))
  const make = (id: string, fields: Record<string, unknown> = { title: id }, kind: Kind = 'task'): AnyRec =>
    createRecord(kind, id, fields, clock, CREATED)
  return { clock, make }
}

const ids = (records: AnyRec[]) => records.map((record) => record.id).sort()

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
