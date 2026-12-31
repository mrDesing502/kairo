import { createClock, createRecord, type AnyRec } from '@kairo/core'
import { runClockContract, runStoreContract } from '@kairo/core/store-contract'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { AccountMismatchError, createExpoStore } from './expo-store'
import { createNodeDb } from './node-db.test-helper'

const root = mkdtempSync(join(tmpdir(), 'kairo-android-'))
const open: { close(): void }[] = []
let files = 0
const nextPath = () => join(root, `${(files += 1)}.sqlite`)
async function store(path = nextPath()) {
  const db = createNodeDb(path)
  open.push(db)
  return createExpoStore(db)
}
const closeAll = () => open.splice(0).forEach((each) => each.close())

afterEach(closeAll)
afterAll(() => rmSync(root, { recursive: true, force: true }))

runStoreContract(() => store())
runClockContract(() => {
  const path = nextPath()
  return async () => store(path)
})

const record = (id: string): AnyRec =>
  createRecord('task', id, { title: id }, createClock('telefono', () => 1000), '2026-12-30T16:00:00.000Z')

describe('createExpoStore', () => {
  it('conserva los datos al cerrar y reabrir', async () => {
    const path = nextPath()
    const first = await store(path)
    await first.saveLocal(record('a'))
    await first.saveLocal(record('b'))
    await first.setAside([record('b')])
    await first.applyRemote([record('r')], 5, ['basura'])
    closeAll()

    const again = await store(path)
    expect((await again.list('task')).map((r) => r.id)).toEqual(['a', 'b', 'r'])
    expect((await again.pending(10)).map((r) => r.id)).toEqual(['a'])
    expect((await again.aside()).local.map((r) => r.id)).toEqual(['b'])
    expect((await again.aside()).remote).toEqual(['basura'])
    expect(await again.cursor()).toBe(5)
  })

  it('las llamadas simultáneas no se pisan ni rompen la transacción', async () => {
    const one = await store()
    const all = ['a', 'b', 'c', 'd', 'e'].map((id) => one.saveLocal(record(id)))
    const broken = createRecord('task', 'mala', { title: 1n }, createClock('pc', () => 1), '2026-12-30T16:00:00.000Z')
    const failing = expect(one.applyRemote([broken], 9)).rejects.toThrow()
    await Promise.all([...all, one.applyRemote([record('r')], 3), failing])
    expect(await one.list('task')).toHaveLength(6)
    expect(await one.cursor()).toBe(3)
    expect(await one.pending(10)).toHaveLength(5)
  })

  it('salta las filas dañadas sin perder las demás', async () => {
    const path = nextPath()
    const first = await store(path)
    await first.saveLocal(record('a'))
    await first.saveLocal(record('b'))
    const raw = new DatabaseSync(path)
    raw.prepare('UPDATE records SET json = ? WHERE rowid = 1').run('{mal')
    raw.close()
    expect((await first.list('task')).map((r) => r.id)).toEqual(['b'])
  })

  it('no abre una base de una versión más nueva', async () => {
    const path = nextPath()
    const raw = new DatabaseSync(path)
    raw.exec('PRAGMA user_version = 99')
    raw.close()
    await expect(store(path)).rejects.toThrow(/más nueva/)
  })

  it('al reabrir, un sello adelantado guardado no bloquea el reloj', async () => {
    const path = nextPath()
    const first = await store(path)
    const clock = createClock('telefono', () => 1000)
    const good = createRecord('task', 'a', { title: 'a' }, clock, '2026-12-27T16:00:00.000Z')
    const stuck = { ...good, id: 'b', stamps: { title: '999999999999999-999999-x' } }
    await first.saveLocal(good)
    await first.saveLocal(stuck)
    closeAll()

    const last = await (await store(path)).lastStamp()
    expect(last).toBe(good.stamps.title)
    expect(() => createClock('telefono', Date.now, last ?? undefined).tick()).not.toThrow()
  })

  it('se liga a la primera cuenta y rechaza otra, también tras reabrir', async () => {
    const path = nextPath()
    const first = await store(path)
    await first.bindAccount('https://uno.example', 'usuario-1')
    await first.bindAccount('https://uno.example/', 'usuario-1')
    closeAll()
    const again = await store(path)
    await expect(again.bindAccount('https://uno.example', 'usuario-2')).rejects.toThrow(AccountMismatchError)
    await expect(again.bindAccount('https://dos.example', 'usuario-1')).rejects.toThrow(/otra cuenta/)
    await again.bindAccount('https://uno.example', 'usuario-1')
  })
})
