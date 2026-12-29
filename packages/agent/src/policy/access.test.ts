import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveVaultRoot } from '../vault/vault.js'
import { createAccess } from './access.js'

let base: string
let values: Map<string, string>
const local = { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }
const folder = (...parts: string[]) => {
  const path = join(base, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-acceso-')))
  values = new Map()
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

async function setup() {
  const projects = folder('proyectos')
  const project = folder('proyectos', 'app')
  const vault = folder('proyectos', 'app', 'vault')
  const data = folder('proyectos', 'app', 'datos')
  const copy = folder('copia')
  for (const root of [project, copy]) {
    mkdirSync(join(root, 'vault'), { recursive: true })
    mkdirSync(join(root, 'datos'), { recursive: true })
    writeFileSync(join(root, 'vault', 'nota.md'), 'x')
    writeFileSync(join(root, 'datos', 'k.txt'), 'x')
  }
  values.set('carpetas', JSON.stringify([projects]))
  await saveVaultRoot(local, vault)
  return { access: createAccess({ local, dataFolder: data }), projects, project, copy }
}

describe('createAccess', () => {
  it('con el vault dentro de una carpeta aprobada, escribir en él queda negado y leer no', async () => {
    const { access, project } = await setup()
    const check = await access.checker(project)
    expect(check(join(project, 'vault', 'nota.md'), 'escribir')).toMatchObject({ allowed: false })
    expect(check(join(project, 'vault', 'nota.md'), 'leer')).toMatchObject({ allowed: true })
    expect(check(join(project, 'a.txt'), 'escribir')).toMatchObject({ allowed: true })
    expect(check(join(project, 'datos', 'k.txt'), 'leer')).toMatchObject({ allowed: false })
  })

  it('en la copia la única raíz es la copia, y el vault y los datos conservan su sitio', async () => {
    const { access, project, copy } = await setup()
    const check = await access.checker(project, copy)
    expect(check(join(copy, 'a.txt'), 'escribir')).toMatchObject({ allowed: true })
    expect(check(join(copy, 'vault', 'nota.md'), 'escribir')).toMatchObject({ allowed: false })
    expect(check(join(copy, 'datos', 'k.txt'), 'leer')).toMatchObject({ allowed: false })
    expect(check(join(project, 'a.txt'), 'leer')).toMatchObject({ allowed: false })
  })

  it('una carpeta que ya no está aprobada no da acceso', async () => {
    const { access, project } = await setup()
    values.set('carpetas', '[]')
    const check = await access.checker(project)
    expect(check(join(project, 'a.txt'), 'leer')).toMatchObject({ allowed: false })
  })
})
