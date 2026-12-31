import { createClock, createMemoryStore, taskSchema } from '@kairo/core'
import { describe, expect, it, vi } from 'vitest'
import { createAdder } from './add-task'

function setup(store = createMemoryStore()) {
  let ids = 0
  const add = createAdder({
    store,
    clock: createClock('telefono', Date.now),
    newId: () => `id-${(ids += 1)}`,
    now: () => new Date('2026-12-30T16:00:00.000Z'),
  })
  return { store, add }
}

describe('anotar', () => {
  it('guarda en el equipo, pendiente de enviar', async () => {
    const { store, add } = setup()
    expect(await add('Comprar café', false)).toEqual({ status: 'guardada' })
    const [task] = await store.pending(10)
    expect(taskSchema.parse(task).fields).toMatchObject({ title: 'Comprar café', source: 'texto', dueOn: null })
  })

  it('guarda el aviso anticipado, y sin fecha reconocida tampoco hay aviso', async () => {
    const { store, add } = setup()
    const text = 'Llamar a Carlos mañana a las 3, 15 minutos antes'
    await add(text, false)
    await add(text, true)
    const [first, second] = (await store.pending(10)).map((record) => taskSchema.parse(record).fields)
    expect(first).toMatchObject({ title: 'Llamar a Carlos', dueTime: '15:00', remindBefore: 15 })
    expect(second).toMatchObject({ title: text, dueTime: null })
    expect(second).not.toHaveProperty('remindBefore')
  })

  it('guarda la repetición, y sin fecha reconocida tampoco', async () => {
    const { store, add } = setup()
    const text = 'Sacar la basura cada lunes'
    await add(text, false)
    await add(text, true)
    const [first, second] = (await store.pending(10)).map((record) => taskSchema.parse(record).fields)
    expect(first).toMatchObject({ title: 'Sacar la basura', dueOn: '2027-01-04', repeat: { every: 'semana' } })
    expect(second).toMatchObject({ title: text, dueOn: null })
    expect(second).not.toHaveProperty('repeat')
  })

  it('el doble toque no crea dos', async () => {
    const { store, add } = setup()
    const results = await Promise.all([add('Comprar café', false), add('Comprar café', false)])
    expect(results.map((result) => result.status)).toEqual(['guardada', 'ignorada'])
    expect(await store.list('task')).toHaveLength(1)
  })

  it('no guarda lo que no cabe y dice por qué', async () => {
    const { store, add } = setup()
    expect(await add('a'.repeat(201), false)).toMatchObject({ status: 'error' })
    expect(await add('  ', false)).toEqual({ status: 'ignorada' })
    expect(await store.list('task')).toEqual([])
  })

  it('si el disco falla avisa y deja volver a intentar', async () => {
    const store = createMemoryStore()
    vi.spyOn(store, 'saveLocal').mockRejectedValueOnce(new Error('disco'))
    const { add } = setup(store)
    expect(await add('uno', false)).toEqual({ status: 'error', message: 'No pude guardar. Tu texto sigue aquí.' })
    expect(await add('uno', false)).toEqual({ status: 'guardada' })
  })
})
