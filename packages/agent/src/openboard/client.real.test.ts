/** Contra el binario real: `OPENBOARD_TEST_BIN=<ruta> npx vitest run packages/agent/src/openboard`. */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createOpenboardClient, type OpenboardClient } from './client.js'

const program = process.env.OPENBOARD_TEST_BIN ?? ''

describe.skipIf(!program)('OpenBoard real', () => {
  let folder: string
  let store: string
  let env: Record<string, string | undefined>
  let api: OpenboardClient
  let key: string
  let id: string

  const notes = 'línea uno\nañadió «más»'
  const card = () => ({
    project: key, title: 'Revisión', notes, status: 'todo', priority: 'high', due: '2027-01-05',
    outsideId: 'k1', agreed: { título: 'Revisión' },
  }) as const
  /** El comando a secas, como lo usaría otra persona. */
  const other = (...args: string[]) =>
    execFileSync(program, [...args, '--store', store], { env: { ...env, OPENBOARD_ACTOR: 'otro' }, encoding: 'utf8' })

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), 'kairo-openboard-'))
    store = join(folder, 'tablero.db')
    writeFileSync(store, '')
    // Las carpetas personales apuntan a la temporal: el tablero por defecto queda fuera de alcance.
    env = { ...process.env, HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_DATA_HOME: folder }
    api = createOpenboardClient({ program, store, env })
    await api.check()
    key = (await api.createProject('Banco de pruebas')).key
  })
  afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))

  it('sin archivo de tablero avisa', async () => {
    const missing = createOpenboardClient({ program, store: join(folder, 'no.db'), env })
    await expect(missing.check()).rejects.toMatchObject({ code: 'sin_tablero' })
  })

  it('crea ligada y al repetir da «ya_enlazada» sin duplicar', async () => {
    id = (await api.createLinked(card())).id
    await expect(api.createLinked(card())).rejects.toMatchObject({ code: 'ya_enlazada', cardId: id })
    await expect(api.tasks(key)).resolves.toMatchObject([{ id, title: 'Revisión', has_notes: true }])
    await expect(api.connections()).resolves.toMatchObject([{ id, outside_id: 'k1', agreed: { título: 'Revisión' } }])
    await expect(api.getTasks([id])).resolves.toMatchObject([{ notes, due: '2027-01-05', priority: 'high' }])
  })

  it('guarda «$5.00 pagar» y «$1.id» tal cual', async () => {
    const made = await api.createLinked({ ...card(), title: '$+5.00 pagar', notes: '$1.id', outsideId: 'k2' })
    expect(made).toMatchObject({ title: '$+5.00 pagar', notes: '$1.id' })
    await expect(api.getTasks([made.id])).resolves.toMatchObject([{ title: '$+5.00 pagar', notes: '$1.id' }])
    await expect(api.update(made.id, { notes: '  $2.x' })).resolves.toMatchObject({ notes: '  $2.x' })
  })

  it('ve en los cambios lo de otro actor y no lo de Kairo', async () => {
    const before = await api.changes(0)
    await api.savePosition(before.at(-1)?.seq ?? 0)
    await api.update(id, { title: 'De Kairo', due: null }, { v: 2 })
    await expect(api.changes()).resolves.toEqual([])
    await expect(api.changes(await api.position())).resolves.toEqual([])
    other('edit', id, '--title', 'De otra persona')
    const seen = await api.changes()
    expect(seen).toContainEqual(expect.objectContaining({ actor: 'otro', entity: 'task', field: 'title', new: 'De otra persona' }))
    expect(seen.every((change) => change.new !== 'De Kairo')).toBe(true)
    await api.savePosition(seen.at(-1)?.seq ?? 0)
    await expect(api.position()).resolves.toBe(seen.at(-1)?.seq)
    await expect(api.changes()).resolves.toEqual([])
  })

  it('archiva y restaura', async () => {
    await expect(api.archive(id, { v: 3 })).resolves.toMatchObject({ archived: true })
    await expect(api.tasks(key, { archived: true })).resolves.toMatchObject([{ id, archived: true }])
    expect((await api.tasks(key)).map((task) => task.id)).not.toContain(id)
    await expect(api.restore(id)).resolves.toMatchObject({ archived: false })
  })

  it('borrada con el comando, desaparece su conexión y se puede ligar otra', async () => {
    other('delete', id, '--yes')
    expect((await api.connections()).map((link) => link.outside_id)).toEqual(['k2'])
    await expect(api.getTasks([id])).rejects.toMatchObject({ code: 'rechazado' })
    const made = await api.createLinked(card())
    await expect(api.link(made.id, 'k3', {})).resolves.toMatchObject({ id: made.id, outside_id: 'k3' })
    await expect(api.setAgreed(made.id, { v: 4 })).resolves.toMatchObject({ agreed: { v: 4 } })
  })
})
