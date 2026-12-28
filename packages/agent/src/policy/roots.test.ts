import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRoots, createRootsReader } from './roots.js'

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-roots-')))
const home = join(base, 'casa')
mkdirSync(home)
const one = join(base, 'uno')
const two = join(base, 'dos con espacios')
mkdirSync(one)
mkdirSync(two)
afterAll(() => rmSync(base, { recursive: true, force: true }))

function memory() {
  const values = new Map<string, string>()
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => void values.set(key, value),
  }
}

describe('carpetas aprobadas', () => {
  it('empieza vacía, añade la ruta real sin repetir y quita', async () => {
    const roots = createRoots(memory(), { home })
    expect(await roots.list()).toEqual([])
    expect(await roots.add(one)).toEqual({ allowed: true, real: one })
    await roots.add(two)
    await roots.add(one)
    expect(await roots.list()).toEqual([one, two])
    await roots.remove(one)
    expect(await roots.list()).toEqual([two])
  })

  it('no guarda lo que checkRoot rechaza', async () => {
    const roots = createRoots(memory(), { home })
    expect(await roots.add(home)).toMatchObject({ allowed: false })
    expect(await roots.add(join(base, 'no-hay'))).toMatchObject({ allowed: false })
    expect(await roots.list()).toEqual([])
  })

  it('un apunte dañado vale por lista vacía', async () => {
    for (const damaged of ['{mal', '"texto"', '[1,2]', '{"a":1}']) {
      const local = memory()
      await createRoots(local, { home }).add(one)
      const [key] = [...local.values.keys()]
      local.values.set(String(key), damaged)
      expect(await createRoots(local, { home }).list()).toEqual([])
    }
  })

  it('la forma de solo lectura no puede cambiarla y descarta las que ya apuntan a otro sitio', async () => {
    const local = memory()
    const moved = join(base, 'movida')
    mkdirSync(moved)
    const roots = createRoots(local, { home })
    await roots.add(one)
    await roots.add(moved)
    const reader = createRootsReader(local)
    expect(Object.keys(reader)).toEqual(['list'])
    expect(await reader.list()).toEqual([one, moved])
    rmSync(moved, { recursive: true })
    symlinkSync(two, moved, 'junction')
    expect(await reader.list()).toEqual([one])
  })
})
