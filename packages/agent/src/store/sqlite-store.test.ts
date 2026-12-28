import { createClock, createRecord, type AnyRec } from '@kairo/core'
import { runStoreContract } from '@kairo/core/store-contract'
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
