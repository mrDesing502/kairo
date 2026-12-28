import { createSqliteStore } from '@kairo/agent'
import { createClock, readPreferences, type Device } from '@kairo/core'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createApp } from './app.js'

const NOW = new Date('2026-12-28T05:30:00.000Z')
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-access-')))
const data = join(base, 'datos')
const project = join(base, 'mi proyecto')
const vault = join(base, 'mi vault')
for (const folder of [data, project, vault]) mkdirSync(folder)

const stores: ReturnType<typeof createSqliteStore>[] = []
let files = 0
afterEach(() => stores.splice(0).forEach((store) => store.close()))
afterAll(() => rmSync(base, { recursive: true, force: true }))

function setup(device: Device = 'pc') {
  const store = createSqliteStore(join(data, `${(files += 1)}.sqlite`))
  stores.push(store)
  const app = createApp({
    store, local: store.local, history: store.history, dataFolder: data, clock: createClock(device, () => NOW.getTime()),
    cloud: null, queue: null, outbox: store.outbox, sha256: (text) => createHash('sha256').update(text).digest('hex'),
    device, now: () => NOW, newId: () => 'x', baseDir: base,
  })
  const say = async (line: string) => (await app.handle(line)).text
  const preferences = async () =>
    readPreferences((await store.list('settings')).find((record) => record.id === 'settings:preferencias'))
  return { say, store, preferences }
}

describe('/carpetas', () => {
  it('muestra la ruta real y solo agrega con «sí»', async () => {
    const { say } = setup()
    expect(await say('/carpetas')).toContain('No hay carpetas')
    expect(await say('/carpetas agregar mi proyecto')).toContain(project)
    expect(await say('si')).toContain('No agregué')
    await say(`/carpetas agregar "${project}"`)
    expect(await say('sí')).toContain('Agregada')
    expect(await say('/carpetas')).toContain(`1. ${project}`)
    expect(await say('/historial')).toContain('carpeta-agregar')
    expect(await say('/carpetas quitar 2')).toContain('/carpetas')
    expect(await say('/carpetas quitar 1')).toContain('Quitada')
    expect(await say('/carpetas')).toContain('No hay carpetas')
    expect(await say('/historial 1')).toContain('carpeta-quitar')
    expect(await say('/historial 1')).not.toContain('carpeta-agregar')
  })

  it('rechaza la carpeta de datos y lo que no es carpeta', async () => {
    const { say } = setup()
    expect(await say('/carpetas agregar datos')).toContain('No se puede')
    expect(await say('/carpetas agregar no-hay')).toContain('No se puede')
    expect(await say('sí')).not.toContain('Agregada')
  })

  it('si la ruta cambia de destino antes del «sí», no agrega', async () => {
    const { say } = setup()
    const other = join(base, 'otra')
    const link = join(base, 'atajo')
    mkdirSync(other)
    symlinkSync(project, link, 'junction')
    expect(await say('/carpetas agregar atajo')).toContain(project)
    rmSync(link, { recursive: false, force: true })
    symlinkSync(other, link, 'junction')
    expect(await say('sí')).toContain('cambió')
    expect(await say('/carpetas')).toContain('No hay carpetas')
  })
})

describe('/vault', () => {
  it('se configura y se quita con confirmación', async () => {
    const { say, store } = setup()
    expect(await say('/vault')).toContain('No hay vault')
    expect(await say('/vault usar mi vault')).toContain(vault)
    expect(await say('sí')).toContain('Vault configurado')
    expect(await say('/vault')).toContain(vault)
    expect(await say('/vault quitar')).toContain('Vault quitado')
    expect(await say('/vault')).toContain('No hay vault')
    expect(store.history.list(2).map((each) => each.action)).toEqual(['vault-quitar', 'vault-usar'])
  })

  it('en la Mac no se configura', async () => {
    const { say } = setup('mac')
    expect(await say('/vault usar mi vault')).toContain('solo en la PC')
    expect(await say('sí')).not.toContain('configurado')
  })
})

describe('/preferencias', () => {
  it('sube exactamente lo mostrado, aunque el archivo cambie después', async () => {
    const { say, preferences, store } = setup()
    const path = join(base, 'mis preferencias.txt')
    writeFileSync(path, 'Respuestas cortas\u202e\r\nSin atribución')
    const shown = await say('/preferencias usar mis preferencias.txt')
    expect(shown).toContain('| Respuestas cortas\\u{202e}')
    expect(shown).toContain('| Sin atribución')
    writeFileSync(path, 'otro texto')
    expect(await say('sí')).toContain('Guardado')
    expect(await preferences()).toEqual({
      summary: 'Respuestas cortas\u202e\nSin atribución', approvedAt: NOW.toISOString(),
    })
    expect(await say('/preferencias')).toContain('Sin atribución')
    expect(store.history.list(1)[0]?.target).toBe('settings:preferencias')
    expect(await say('/preferencias quitar')).toContain('vacío')
    expect(await preferences()).toEqual({ summary: '', approvedAt: null })
  })

  it('no sube sin «sí», ni archivos largos, vacíos o protegidos', async () => {
    const { say, preferences } = setup()
    writeFileSync(join(base, 'largo.txt'), 'x'.repeat(2001))
    writeFileSync(join(base, 'vacio.txt'), ' \n')
    writeFileSync(join(base, '.env'), 'CLAVE=1')
    writeFileSync(join(base, 'bien.txt'), 'hola')
    for (const name of ['largo.txt', 'vacio.txt', '.env', 'no-hay.txt']) {
      expect(await say(`/preferencias usar ${name}`), name).not.toContain('CLAVE')
      expect(await say('sí')).not.toContain('Guardado')
    }
    await say('/preferencias usar bien.txt')
    expect(await say('no')).toContain('No guardé')
    expect(await preferences()).toEqual({ summary: '', approvedAt: null })
  })
})
