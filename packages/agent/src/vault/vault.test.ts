import { payloadHash } from '@kairo/core'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { capabilitiesFor, createVault } from './vault.js'

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-vault-')))
const root = join(base, 'vault')
afterAll(() => rmSync(base, { recursive: true, force: true }))

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')

function note(path: string, text: string) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, text)
}

note('Preferencias_Dev.md', 'uso tabs')
note('Proyectos/Kairo.md', 'ficha de kairo')
note('Errores/fallo.md', '---\nproyecto: "KAIRÓ"\n---\nerror conocido')
note('Decisiones/a.md', "---\r\ntags: x\r\nproyecto: 'kairo'\r\n---\r\ndecisión")
note('Decisiones/ajena.md', '---\nproyecto: Otro\n---\nno va')
note('Decisiones/cuerpo.md', 'proyecto: Kairo\nfuera del frontmatter')
note('00 - Plantillas/Preferencias_Plantilla.md', 'plantilla')
note('.obsidian/Preferencias_Oculta.md', 'oculta')
note('Preferencias.txt', 'no es md')
mkdirSync(join(base, 'fuera'))
writeFileSync(join(base, 'fuera', 'Preferencias_Fuera.md'), 'de fuera')
symlinkSync(join(base, 'fuera'), join(root, 'enlace'), 'junction')

const vault = createVault({ root, sha256 })

describe('notesFor', () => {
  it('sin proyecto da solo las preferencias', async () => {
    const text = await vault.notesFor(null)
    expect(text).toContain('### Preferencias_Dev.md\nuso tabs')
    for (const absent of ['ficha', 'plantilla', 'oculta', 'no es md', 'de fuera']) expect(text).not.toContain(absent)
  })

  it('con proyecto: preferencias, ficha y lo marcado con su nombre, en ese orden', async () => {
    const text = await vault.notesFor('kairo')
    const headers = text.split('\n').filter((line) => line.startsWith('### '))
    expect(headers).toEqual([
      '### Preferencias_Dev.md', '### Proyectos/Kairo.md', '### Decisiones/a.md', '### Errores/fallo.md',
    ])
    expect(text).not.toContain('no va')
    expect(text).not.toContain('fuera del frontmatter')
  })

  it('el nombre del proyecto nunca se usa como ruta', async () => {
    const text = await vault.notesFor('../fuera/Preferencias_Fuera')
    expect(text).not.toContain('de fuera')
    expect(text).not.toContain('ficha')
  })

  it('recorta por nota y en total, y lo dice', async () => {
    const big = join(base, 'grande')
    mkdirSync(big)
    for (let i = 0; i < 20; i += 1) writeFileSync(join(big, `Preferencias_${i}.md`), 'z'.repeat(20_000))
    const text = await createVault({ root: big, sha256 }).notesFor(null)
    expect(text.length).toBeLessThan(42_000)
    expect(text).toContain('[nota recortada]')
    expect(text).toMatch(/\[se omitieron \d+ notas/)
  })

  it('una nota ilegible o un vault que no existe no fallan', async () => {
    const odd = join(base, 'raro')
    mkdirSync(join(odd, 'Preferencias.md'), { recursive: true })
    writeFileSync(join(odd, 'Preferencias_ok.md'), 'bien')
    expect(await createVault({ root: odd, sha256 }).notesFor(null)).toContain('bien')
    expect(await createVault({ root: join(base, 'no-hay'), sha256 }).notesFor(null)).toBe('')
  })
})

describe('proposeNote', () => {
  it('crear: pide aprobación con el contenido completo y no escribe', async () => {
    const content = 'línea 1\nlínea 2'
    const request = await vault.proposeNote({ kind: 'crear', path: 'Decisiones/nueva.md', content })
    const preview = { ruta: 'Decisiones/nueva.md', tipo: 'crear', contenido: content }
    expect(request).toEqual({ action: 'vault-escribir', preview, payloadHash: payloadHash('vault-escribir', preview, sha256) })
    expect(existsSync(join(root, 'Decisiones', 'nueva.md'))).toBe(false)
  })

  it('agregar: firma el contenido actual sin incluirlo', async () => {
    const request = await vault.proposeNote({ kind: 'agregar', path: 'Proyectos/Kairo.md', content: 'más' })
    expect(request.preview).toEqual({
      ruta: 'Proyectos/Kairo.md', tipo: 'agregar', contenido: 'más', sha256Anterior: sha256('ficha de kairo'),
    })
    expect(JSON.stringify(request)).not.toContain('ficha de kairo')
    expect(readFileSync(join(root, 'Proyectos', 'Kairo.md'), 'utf8')).toBe('ficha de kairo')
  })

  it('agregar: la huella es de los bytes y una nota de más de 1 MB se rechaza', async () => {
    writeFileSync(join(root, 'ff.md'), Buffer.from([0xff]))
    writeFileSync(join(root, 'fe.md'), Buffer.from([0xfe]))
    const hashOf = async (path: string) => {
      const { preview } = await vault.proposeNote({ kind: 'agregar', path, content: 'x' })
      return (preview as { sha256Anterior: string }).sha256Anterior
    }
    expect(await hashOf('ff.md')).toBe(sha256(Buffer.from([0xff])))
    expect(await hashOf('ff.md')).not.toBe(await hashOf('fe.md'))
    writeFileSync(join(root, 'enorme.md'), Buffer.alloc(2 * 1024 * 1024, 'a'))
    await expect(vault.proposeNote({ kind: 'agregar', path: 'enorme.md', content: 'x' })).rejects.toThrow('grande')
  })

  it('rechaza lo que no debe escribirse', async () => {
    const bad: [string, 'crear' | 'agregar'][] = [
      ['../fuera/x.md', 'crear'],
      [join(root, 'x.md'), 'crear'],
      ['x.txt', 'crear'],
      ['NoExiste/x.md', 'crear'],
      ['.obsidian/x.md', 'crear'],
      ['Proyectos/.oculta.md', 'crear'],
      ['00 - Plantillas/x.md', 'crear'],
      ['enlace/x.md', 'crear'],
      ['Proyectos/Kairo.md', 'crear'],
      ['Proyectos/nada.md', 'agregar'],
    ]
    for (const [path, kind] of bad) {
      await expect(vault.proposeNote({ kind, path, content: 'x' }), path).rejects.toThrow()
    }
    await expect(vault.proposeNote({ kind: 'crear', path: 'y.md', content: 'a\u0000' })).rejects.toThrow()
    await expect(vault.proposeNote({ kind: 'crear', path: 'y.md', content: 'x'.repeat(100_001) })).rejects.toThrow()
  })
})

describe('capabilitiesFor', () => {
  it('el vault existe en la PC y en la Mac, si está configurado', () => {
    expect(capabilitiesFor({ device: 'pc', claude: true, n8n: true, vault: root })).toEqual(['claude', 'n8n', 'vault'])
    expect(capabilitiesFor({ device: 'mac', claude: true, n8n: false, vault: root })).toEqual(['claude', 'vault'])
    expect(capabilitiesFor({ device: 'mac', claude: true, n8n: false, vault: null })).toEqual(['claude'])
    expect(capabilitiesFor({ device: 'telefono', claude: false, n8n: false, vault: root })).toEqual([])
    expect(capabilitiesFor({ device: 'pc', claude: false, n8n: false, vault: null })).toEqual([])
  })
})
