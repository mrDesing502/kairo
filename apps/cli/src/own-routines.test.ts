import { createClock, createMemoryOutbox, createMemoryStore } from '@kairo/core'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'

function memoryLocal() {
  const values = new Map<string, string>()
  return {
    values,
    get: async (key: string) => values.get(key) ?? null,
    set: async (key: string, value: string) => void values.set(key, value),
  }
}

// Lunes 28 de diciembre de 2026, 7:00 en Guatemala.
const NOW = new Date('2026-12-28T13:00:00.000Z')
const ASK = '¿Cuánto le tomará? (Enter para saltar)'

function setup({ local = memoryLocal(), announce }: { local?: ReturnType<typeof memoryLocal>; announce?: (text: string) => void } = {}) {
  const store = createMemoryStore()
  let id = 0
  const app = createApp({
    store,
    local,
    clock: createClock('pc', () => NOW.getTime()),
    cloud: null,
    queue: null,
    outbox: createMemoryOutbox(),
    sha256: (text) => text,
    device: 'pc',
    now: () => NOW,
    newId: () => `${(++id).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`,
    announce,
  })
  const say = async (line: string) => (await app.handle(line)).text
  const titles = async () => (await store.list('task')).map((record) => JSON.stringify(record))
  async function define(line: string) {
    await say(line)
    return say('s')
  }
  return { app, local, say, define, titles }
}

describe('crear una rutina', () => {
  it('muestra los pasos, pregunta y guarda con «sí»', async () => {
    const { say, local } = setup()
    expect(await say('Kairo, cuando diga Modo Estudio: /lista, qué sigue')).toBe(
      'Rutina «Modo Estudio»:\n  1. /lista\n  2. qué sigue\n¿La guardo? (s/n)',
    )
    expect(local.values.has('rutinas')).toBe(false)
    expect(await say('sí')).toBe('Guardada. Di «Modo Estudio» para usarla.')
    expect(JSON.parse(local.values.get('rutinas') ?? '')).toEqual([{ name: 'Modo Estudio', steps: ['/lista', 'qué sigue'] }])
  })

  it('con «n» no guarda', async () => {
    const { say, local } = setup()
    await say('cuando diga estudio: qué sigue')
    expect(await say('n')).toBe('No la guardé.')
    expect(local.values.has('rutinas')).toBe(false)
  })

  it('otra línea no la contesta y se atiende como orden', async () => {
    const { say, local } = setup()
    await say('cuando diga estudio: qué sigue')
    expect(await say('qué sigue')).toBe('No hay nada pendiente.')
    expect(local.values.has('rutinas')).toBe(false)
  })

  it('avisa si reemplaza y reemplaza', async () => {
    const { say, define, local } = setup()
    await define('cuando diga estudio: qué sigue')
    expect(await say('cuando diga Estudió: /lista')).toContain('Ya tienes «estudio»: la reemplaza.')
    await say('s')
    expect(JSON.parse(local.values.get('rutinas') ?? '')).toEqual([{ name: 'Estudió', steps: ['/lista'] }])
  })

  it.each([
    ['cuando diga estudio: qué sigue, /push @kairo', 'No entiendo o no permito el paso «/push @kairo»'],
    ['cuando diga qué sigue: /lista', 'no sirve como nombre'],
    ['cuando diga estudio: ', 'al menos un paso'],
    [`cuando diga estudio: ${Array(11).fill('qué sigue').join(', ')}`, 'hasta 10 pasos'],
    [`cuando diga estudio: anota ${'a'.repeat(500)}`, '500 caracteres'],
  ])('rechaza «%s»', async (line, message) => {
    const { say, local } = setup()
    expect(await say(line)).toContain(message)
    await say('s')
    expect(local.values.has('rutinas')).toBe(false)
  })

  it('admite 20 como mucho, pero deja reemplazar', async () => {
    const { say, define } = setup()
    for (let n = 1; n <= 20; n += 1) await define(`cuando diga rutina ${n}: qué sigue`)
    expect(await say('cuando diga otra: qué sigue')).toContain('Ya tienes 20 rutinas')
    expect(await say('cuando diga rutina 3: /lista')).toContain('¿La guardo?')
  })
})

describe('ejecutar', () => {
  it('va en orden, cada paso con su marca, y sobrevive a recrear la app', async () => {
    const first = setup()
    await first.define('cuando diga estudio: /lista, qué sigue')
    const { say } = setup({ local: first.local })
    expect(await say('Kairo, ESTUDIO, por favor.')).toBe('▸ /lista\nNo hay tareas pendientes.\n▸ qué sigue\nNo hay nada pendiente.')
  })

  it.each(['¿estudio?', 'estudio?'])('«%s» no la ejecuta', async (line) => {
    const { say, define } = setup()
    await define('cuando diga estudio: qué sigue')
    expect(await say(line)).toContain('¿Lo guardo como tarea?')
  })

  it('se detiene en una pregunta y sigue al contestarla', async () => {
    const { say, define } = setup()
    await define('cuando diga estudio: anota leer, qué sigue')
    const paused = await say('estudio')
    expect(paused).toContain(ASK)
    expect(paused).not.toContain('▸ qué sigue')
    const rest = await say('1 hora')
    expect(rest).toContain('Duración anotada')
    expect(rest).toContain('▸ qué sigue\nSigue: leer')
  })

  it('una respuesta inválida repite la pregunta y sigue esperando', async () => {
    const { say, define } = setup()
    await say('anota leer uno 1 hora')
    await say('anota leer dos 1 hora')
    await define('cuando diga estudio: empiezo leer, qué sigue')
    expect(await say('estudio')).toContain('Escribe el número')
    expect(await say('9')).toBe('Escribe un número del 1 al 2.')
    expect(await say('2')).toContain('▸ qué sigue')
  })

  it('otra orden la abandona y se atiende', async () => {
    const { say, define } = setup()
    await define('cuando diga estudio: anota leer, qué sigue, /lista')
    await say('estudio')
    const reply = await say('/clima')
    expect(reply).toContain('Dejé la rutina «estudio»: faltaba «qué sigue», «/lista».\n')
    expect(reply).toContain('No tienes ciudad para el clima')
    expect(await say('1 hora')).toContain('¿Lo guardo como tarea?')
  })

  it.each(['deja la rutina', 'Cancela la rutina.'])('«%s» la corta', async (line) => {
    const { say, define } = setup()
    await define('cuando diga estudio: anota leer, qué sigue')
    await say('estudio')
    expect(await say(line)).toBe('Dejé la rutina «estudio»: faltaba «qué sigue».')
    expect(await say(line)).toBe('No hay ninguna rutina en marcha.')
  })

  it('con announce, lo hecho se muestra sin esperar a lo que falta', async () => {
    const announce = vi.fn<(text: string) => void>()
    const { say, define } = setup({ announce })
    await define('cuando diga estudio: /lista, qué sigue')
    expect(await say('estudio')).toBe('▸ qué sigue\nNo hay nada pendiente.')
    expect(announce).toHaveBeenCalledExactlyOnceWith('▸ /lista\nNo hay tareas pendientes.')
  })

  it('las frases fijas llaman a lo mismo que sus comandos', async () => {
    const { say } = setup()
    await say('anota leer 1 hora')
    expect(await say('mis prioridades')).toContain('¿Empezamos con estas? (s/n)')
    expect(await say('s')).toContain('Listo')
    expect(await say('mis sugerencias')).toBe(await say('/sugerencias'))
    expect(await say('¿cómo está el clima?')).toBe(await say('/clima'))
    expect(await say('buenas noches')).toContain('Cierre del día')
    expect(await setup().say('buenos días')).toBe(await setup().say('/iniciar-dia'))
  })

  it('un paso que falla olvida la rutina', async () => {
    const { app, say, define, local } = setup()
    await define('cuando diga estudio: anota leer, /clima, qué sigue')
    await say('estudio')
    const get = local.get
    local.get = async (key) => (key === 'weather.city' ? Promise.reject(new Error('disco')) : get(key))
    await expect(app.handle('1 hora')).rejects.toThrow('disco')
    local.get = get
    expect(await say('deja la rutina')).toBe('No hay ninguna rutina en marcha.')
  })
})

describe('lo guardado', () => {
  it('un paso prohibido metido a mano no se ejecuta', async () => {
    const local = memoryLocal()
    local.values.set('rutinas', JSON.stringify([{ name: 'mala', steps: ['/push @kairo', 'anota no'] }]))
    const { say, titles } = setup({ local })
    expect(await say('mala')).toBe('▸ /push @kairo\nEse paso no se permite en una rutina. Dejé la rutina «mala».')
    expect(await titles()).toEqual([])
  })

  it.each(['no es json', '{"a":1}', '[{"name":"x","steps":[]}]'])('ilegible («%s»): avisa y no lo pisa', async (raw) => {
    const local = memoryLocal()
    local.values.set('rutinas', raw)
    const { say } = setup({ local })
    expect(await say('mis rutinas')).toContain('No puedo leer las rutinas guardadas')
    expect(await say('/rutinas quitar 1')).toContain('No puedo leer')
    expect(await say('borra la rutina x')).toContain('No puedo leer')
    expect(await say('estudio')).toContain('No puedo leer')
    expect(local.values.get('rutinas')).toBe(raw)
    expect(await say('cuando diga estudio: qué sigue')).toContain('las aparto')
    expect(local.values.get('rutinas')).toBe(raw)
    await say('s')
    expect(local.values.get('rutinas.ilegibles')).toBe(raw)
    expect(await say('mis rutinas')).toContain('estudio')
  })
})

describe('listar y borrar', () => {
  it('sin rutinas explica cómo crear una', async () => {
    const { say } = setup()
    expect(await say('mis rutinas')).toContain('cuando diga modo estudio:')
    expect(await say('/rutinas')).toContain('cuando diga modo estudio:')
    expect(await say('/ayuda')).toContain('/rutinas [quitar <n>]')
  })

  it('las lista y las borra por número o por nombre', async () => {
    const { say, define } = setup()
    await define('cuando diga estudio: /lista, qué sigue')
    await define('cuando diga descanso: qué sigue')
    await define('cuando diga alba: /lista')
    expect(await say('mis rutinas')).toBe('Rutinas:\n  1. estudio: /lista · qué sigue\n  2. descanso: qué sigue\n  3. alba: /lista')
    expect(await say('/rutinas quitar 4')).toBe('Escribe un número del 1 al 3.')
    expect(await say('/rutinas quitar 1')).toBe('Borré la rutina «estudio».')
    expect(await say('borra la rutina Descanso')).toBe('Borré la rutina «descanso».')
    expect(await say('borra la rutina otra')).toBe('No tengo la rutina «otra».')
    expect(await say('/rutinas otra')).toContain('Usa /rutinas')
  })
})
