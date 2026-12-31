import { createClock, createOrder, createRecord, type AnyRec } from '@kairo/core'
import { runClockContract, runStoreContract } from '@kairo/core/store-contract'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { AccountMismatchError, createSqliteStore, type SqliteStore } from './sqlite-store.js'

const root = mkdtempSync(join(tmpdir(), 'kairo-store-'))
const open: SqliteStore[] = []
let files = 0
const nextPath = () => join(root, `${(files += 1)}.sqlite`)
function store(path = nextPath()) {
  const created = createSqliteStore(path)
  open.push(created)
  return created
}
const closeAll = () => open.splice(0).forEach((each) => each.close())

afterEach(closeAll)
afterAll(() => rmSync(root, { recursive: true, force: true }))

runStoreContract(async () => store())
runClockContract(() => {
  const path = nextPath()
  return async () => store(path)
})

const record = (id: string): AnyRec =>
  createRecord('task', id, { title: id }, createClock('pc', () => 1000), '2026-12-27T16:00:00.000Z')

describe('createSqliteStore', () => {
  it('conserva los datos al cerrar y reabrir', async () => {
    const path = nextPath()
    const first = store(path)
    await first.saveLocal(record('a'))
    await first.saveLocal(record('b'))
    await first.setAside([record('b')])
    await first.applyRemote([record('r')], 5, ['basura'])
    closeAll()

    const again = store(path)
    expect((await again.list('task')).map((r) => r.id)).toEqual(['a', 'b', 'r'])
    expect((await again.pending(10)).map((r) => r.id)).toEqual(['a'])
    expect((await again.aside()).remote).toEqual(['basura'])
    expect((await again.aside()).local.map((r) => r.id)).toEqual(['b'])
    expect(await again.cursor()).toBe(5)
    expect(await again.lastStamp()).toBe(record('a').stamps.title)
  })

  it('dos conexiones a la misma carpeta ven y fusionan lo mismo', async () => {
    const path = nextPath()
    const one = store(path)
    const two = store(path)
    await one.saveLocal(record('a'))
    await two.saveLocal(record('b'))
    expect(await one.list('task')).toHaveLength(2)
  })

  it('salta las filas dañadas y las cuenta', async () => {
    const path = nextPath()
    const first = store(path)
    await first.saveLocal(record('a'))
    await first.saveLocal(record('b'))
    const raw = new DatabaseSync(path)
    raw.prepare('UPDATE records SET json = ? WHERE rowid = 1').run('{mal')
    raw.prepare('UPDATE records SET json = ? WHERE rowid = 2').run('{"kind":"task"}')
    raw.close()
    expect(await first.list('task')).toEqual([])
    expect(await first.pending(10)).toEqual([])
    expect(first.damaged()).toBe(2)
    await first.saveLocal(record('a'))
    expect(await first.list('task')).toHaveLength(1)
  })

  it('usa WAL y marca la versión del esquema', () => {
    const path = nextPath()
    store(path)
    const raw = new DatabaseSync(path)
    expect(raw.prepare('PRAGMA journal_mode').get()).toMatchObject({ journal_mode: 'wal' })
    expect(raw.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 1 })
    raw.close()
  })

  it('no abre una carpeta creada por una versión más nueva', () => {
    const path = nextPath()
    const raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version = 99')
    raw.close()
    expect(() => createSqliteStore(path)).toThrow(/más nueva/)
  })

  it('al reabrir, un sello adelantado guardado no bloquea el reloj', async () => {
    const path = nextPath()
    const first = store(path)
    const clock = createClock('pc', () => 1000)
    const good = createRecord('task', 'a', { title: 'a' }, clock, '2026-12-27T16:00:00.000Z')
    const stuck = { ...good, id: 'b', stamps: { title: '999999999999999-999999-x' } }
    await first.saveLocal(good)
    await first.saveLocal(stuck)
    closeAll()

    const last = await (store(path)).lastStamp()
    expect(last).toBe(good.stamps.title)
    expect(() => createClock('pc', Date.now, last ?? undefined).tick()).not.toThrow()
  })

  it('se liga a la primera cuenta y rechaza otra, también tras reabrir', () => {
    const path = nextPath()
    const first = store(path)
    first.bindAccount('https://uno.example', 'usuario-1')
    first.bindAccount('https://uno.example/', 'usuario-1')
    closeAll()
    const again = store(path)
    expect(() => again.bindAccount('https://uno.example', 'usuario-2')).toThrow(AccountMismatchError)
    expect(() => again.bindAccount('https://dos.example', 'usuario-1')).toThrow(/otra cuenta/)
    again.bindAccount('https://uno.example', 'usuario-1')
  })
})

const order = (n: number) =>
  createOrder(
    { type: 'trabajo', request: `pedido ${n}` },
    { id: `10000000-0000-4000-8000-00000000000${n}`, createdAt: '2026-12-27T16:00:00.000Z' },
  )

describe('bandeja de órdenes en SQLite', () => {
  it('conserva pendientes y apartadas al reabrir', async () => {
    const path = nextPath()
    const first = store(path)
    await first.outbox.add(order(1))
    await first.outbox.add(order(2))
    await first.outbox.add({ ...order(1), request: 'otra' })
    await first.outbox.setAside(order(2).id, 'no vale')
    closeAll()

    const again = store(path)
    expect(await again.outbox.pending()).toEqual([order(1)])
    expect(await again.outbox.aside()).toEqual([{ id: order(2).id, request: 'pedido 2', reason: 'no vale' }])
    await again.outbox.remove(order(1).id)
    expect(await again.outbox.pending()).toEqual([])
  })

  it('abre una base de la versión anterior sin perder nada', async () => {
    const path = nextPath()
    const raw = new DatabaseSync(path)
    raw.exec(`
      CREATE TABLE records (key TEXT PRIMARY KEY, kind TEXT NOT NULL, json TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE unread (key TEXT PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 1;
    `)
    raw.prepare('INSERT INTO records VALUES (?, ?, ?, ?)').run('["task","a"]', 'task', JSON.stringify(record('a')), 'pendiente')
    raw.close()
    const opened = store(path)
    await opened.outbox.add(order(1))
    expect((await opened.list('task')).map((each) => each.id)).toEqual(['a'])
    expect(await opened.outbox.pending()).toHaveLength(1)
  })

  it('lee una orden anotada antes de que existiera el equipo', async () => {
    const path = nextPath()
    const first = store(path)
    await first.outbox.add(order(1))
    const raw = new DatabaseSync(path)
    const { id, type, request, project, needs, createdAt } = order(1)
    raw.prepare('UPDATE outbox SET json = ? WHERE id = ?').run(
      JSON.stringify({ id, type, request, project, needs, createdAt }), id,
    )
    raw.close()
    expect(await first.outbox.pending()).toEqual([{ ...order(1), device: null }])
    expect(await first.outbox.aside()).toEqual([])
  })

  it('una fila dañada se muestra como apartada y no frena las demás', async () => {
    const path = nextPath()
    const first = store(path)
    await first.outbox.add(order(1))
    await first.outbox.add(order(2))
    const raw = new DatabaseSync(path)
    raw.prepare('UPDATE outbox SET json = ? WHERE id = ?').run('{mal', order(1).id)
    raw.close()
    expect(await first.outbox.pending()).toEqual([order(2)])
    expect(await first.outbox.aside()).toMatchObject([{ id: order(1).id }])
  })
})

describe('estado local', () => {
  it('se guarda al reabrir, no se sincroniza y no toca las carpetas de antes', async () => {
    const path = nextPath()
    const first = store(path)
    await first.saveLocal(record('a'))
    expect(await first.local.get('dia')).toBeNull()
    await first.local.set('dia', '2026-12-27')
    await first.local.set('dia', '2026-12-28')
    closeAll()

    const again = store(path)
    expect(await again.local.get('dia')).toBe('2026-12-28')
    expect(await again.local.get('account')).toBeNull()
    expect((await again.pending(10)).map((r) => r.id)).toEqual(['a'])
  })
})
