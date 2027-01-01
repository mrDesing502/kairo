import { createClock, createMemoryOutbox, createMemoryStore } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createApp } from './app.js'

/** Lunes 28 de diciembre a la hora de Guatemala dada. */
function setup(time = '06:00') {
  const now = new Date(`2026-12-28T${time}:00.000-06:00`)
  let ids = 0
  const store = createMemoryStore()
  const app = createApp({
    store,
    local: { get: async () => null, set: async () => {} },
    clock: createClock('pc', () => now.getTime()),
    cloud: null,
    queue: null,
    outbox: createMemoryOutbox(),
    sha256: (text) => text,
    device: 'pc',
    now: () => now,
    newId: () => `id-${String((ids += 1)).padStart(3, '0')}`,
  })
  const say = async (line: string) => (await app.handle(line)).text
  const add = async (...titles: string[]) => {
    for (const title of titles) {
      await say(`anota ${title}`)
      await say('')
    }
  }
  return { say, add, store }
}

describe('CLI · /plan', () => {
  it('muestra cada trozo con su hora, lo no estimado y lo que queda libre', async () => {
    const { say, add } = setup()
    await add('informe 1 hora', 'correo')
    expect(await say('/plan')).toBe(
      [
        'Plan de hoy:',
        '  06:30–07:20 informe (1 de 2)',
        '  07:30–07:40 informe (2 de 2)',
        '  07:40–08:20 correo (1 de 2) · sin estimar',
        '  09:00–09:10 correo (2 de 2) · sin estimar',
        'Quedan 4 h 50 min de enfoque libres.',
      ].join('\n'),
    )
  })

  it('dice qué no cabe y qué daría el bloque opcional', async () => {
    const { say, add } = setup('15:30')
    await add('informe 1 hora', 'correo')
    expect(await say('/plan')).toBe(
      [
        'Plan de hoy:',
        '  15:30–16:20 informe',
        'No cabe hoy (2):',
        '- informe: faltan 10 min',
        '- correo: 50 min · sin estimar',
        'El bloque opcional daría 1 h 40 min más: /enfoque aceptar',
      ].join('\n'),
    )
    await say('/enfoque aceptar')
    expect(await say('/plan')).not.toContain('No cabe')
  })

  it('recorta una lista larga de lo que no cabe', async () => {
    const { say, add } = setup('19:00')
    await add(...Array.from({ length: 12 }, (_, index) => `cosa ${index + 1}`))
    const text = await say('/plan')
    expect(text).toMatch(/^Hoy ya no queda tiempo de enfoque\.\nNo cabe hoy \(12\):/)
    expect(text).toMatch(/ {2}y 2 más\.$/)
  })

  it('sin tareas o en día libre lo dice, y no guarda nada', async () => {
    const { say, add, store } = setup()
    expect(await say('/plan')).toBe('No hay tareas para repartir hoy.')
    await add('informe')
    const before = JSON.stringify(await store.list('task'))
    await say('/plan')
    expect(JSON.stringify(await store.list('task'))).toBe(before)
    await say('día libre')
    expect(await say('/plan')).toBe('Hoy es día libre: no reparto tareas.')
  })
})
