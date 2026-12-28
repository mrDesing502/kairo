import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, describe, expect, it } from 'vitest'
import { createSqliteStore } from './sqlite-store.js'

const root = mkdtempSync(join(tmpdir(), 'kairo-history-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const entry = { at: '2026-12-28T05:00:00.000Z', orderId: null, action: 'carpeta-agregar', target: 'C:\\x', outcome: 'ok' }

describe('historial', () => {
  it('solo añade y lista lo más reciente primero, también al reabrir', () => {
    const path = join(root, 'a.sqlite')
    const first = createSqliteStore(path)
    first.history.add(entry)
    first.history.add({ ...entry, orderId: 'o1', action: 'leer' })
    expect(Object.keys(first.history).sort()).toEqual(['add', 'list'])
    first.close()
    const again = createSqliteStore(path)
    expect(again.history.list(10).map((each) => [each.action, each.orderId])).toEqual([
      ['leer', 'o1'],
      ['carpeta-agregar', null],
    ])
    expect(again.history.list(1)).toHaveLength(1)
    expect(again.history.list(0)).toEqual([])
    again.close()
  })

  it('deja los textos en una línea, sin controles y recortados', () => {
    const store = createSqliteStore(join(root, 'b.sqlite'))
    store.history.add({
      ...entry, action: 'a'.repeat(500), target: `hola\r\n\tmundo\u001b[31m\u202e  fin`, outcome: '😀'.repeat(1000),
    })
    const [saved] = store.history.list(1)
    expect(saved?.action).toHaveLength(80)
    expect(saved?.target).toBe('hola mundo [31m fin')
    expect(Array.from(saved?.outcome ?? '')).toHaveLength(200)
    expect(() => store.history.add({ ...entry, at: 'ayer' })).toThrow()
    store.close()
  })

  it('aparece al abrir una base anterior sin perder datos', async () => {
    const path = join(root, 'c.sqlite')
    const first = createSqliteStore(path)
    await first.local.set('algo', 'valor')
    first.close()
    const raw = new DatabaseSync(path)
    raw.exec('DROP TABLE history')
    raw.close()
    const again = createSqliteStore(path)
    expect(again.history.list(5)).toEqual([])
    expect(await again.local.get('algo')).toBe('valor')
    again.close()
  })
})
