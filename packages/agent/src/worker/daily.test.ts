import { createClock, createMemoryStore, createTask, type AnyRec, type SyncState } from '@kairo/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LocalState } from '../store/sqlite-store.js'
import { startDay, type StartDayCloud } from './daily.js'

const NOW = new Date('2026-12-28T13:00:00.000Z')
const FULL = 'Estoy ingresando a su agenda'

function memoryLocal(): LocalState {
  const values = new Map<string, string>()
  return { get: async (key) => values.get(key) ?? null, set: async (key, value) => void values.set(key, value) }
}

/** El reclamo del servidor: el primero del día se lo queda. */
function server() {
  const owners = new Map<string, string>()
  return (device: string): StartDayCloud => ({
    sync: async () => 'al_dia',
    claim: async (day) => {
      if (!owners.has(day)) owners.set(day, device)
      return owners.get(day) === device
    },
  })
}

function setup(cloud: StartDayCloud | null, local = memoryLocal(), now = NOW) {
  const store = createMemoryStore()
  const run = () => startDay({ store, local, cloud, device: 'pc', now: () => now })
  return { store, local, run }
}

afterEach(() => vi.useRealTimers())

describe('startDay', () => {
  it('dos equipos a la vez dan un saludo completo y uno breve', async () => {
    const connect = server()
    const [one, two] = await Promise.all([setup(connect('pc')).run(), setup(connect('telefono')).run()])
    expect([one, two].filter((each) => each.greeting.includes(FULL))).toHaveLength(1)
    expect([one, two].map((each) => each.greeting)).toContain('Buenos días, señor.')
  })

  it('el mismo equipo no repite el saludo completo el mismo día, pero sí al siguiente', async () => {
    const connect = server()
    const local = memoryLocal()
    expect((await setup(connect('pc'), local).run()).greeting).toContain(FULL)
    expect((await setup(connect('pc'), local).run()).greeting).not.toContain(FULL)
    const tomorrow = new Date('2026-12-29T13:00:00.000Z')
    expect((await setup(connect('pc'), local, tomorrow).run()).greeting).toContain(FULL)
  })

  it('si se perdió la respuesta del reclamo, el dueño no repite el saludo ya dado', async () => {
    const connect = server()
    const local = memoryLocal()
    const lost: StartDayCloud = {
      sync: async () => 'al_dia',
      claim: async (day) => {
        await connect('pc').claim(day)
        throw new Error('sin respuesta')
      },
    }
    expect((await setup(lost, local).run()).greeting).toContain(FULL)
    expect((await setup(connect('pc'), local).run()).greeting).not.toContain(FULL)
  })

  it.each<[SyncState, string]>([
    ['sin_conexion', 'Sin conexión'],
    ['sin_sesion', '/entrar'],
    ['pausado', 'pausado'],
  ])('con %s avisa y usa la copia local', async (state, text) => {
    const claim = vi.fn(async () => true)
    const { store, run } = setup({ sync: async () => state, claim })
    const task = createTask({ title: 'local' }, { id: 't', createdAt: NOW.toISOString(), clock: createClock('pc', () => 1) })
    await store.saveLocal(task as unknown as AnyRec)
    const briefing = await run()
    expect(briefing.warnings.join(' ')).toContain(text)
    expect(briefing.proposals.map((each) => each.fields.title)).toEqual(['local'])
    expect(briefing.greeting).toContain(FULL)
  })

  it('sin internet solo el primero del día en el equipo es completo', async () => {
    const offline: StartDayCloud = { sync: async () => 'sin_conexion', claim: async () => false }
    const local = memoryLocal()
    expect((await setup(offline, local).run()).greeting).toContain(FULL)
    expect((await setup(offline, local).run()).greeting).not.toContain(FULL)
  })

  it.each(['sincronización', 'reclamo'])('una %s colgada no pasa de 10 segundos y no deja rechazos sueltos', async (stuck) => {
    vi.useFakeTimers()
    let fail: (error: Error) => void = () => {}
    const hang = new Promise<never>((_resolve, reject) => (fail = reject))
    const slow = async (): Promise<SyncState> => {
      await new Promise((resolve) => setTimeout(resolve, 6000))
      return 'al_dia'
    }
    const cloud: StartDayCloud = stuck === 'sincronización' ? { sync: () => hang, claim: async () => true } : { sync: slow, claim: () => hang }
    let done = false
    const result = setup(cloud).run().finally(() => (done = true))
    await vi.advanceTimersByTimeAsync(9999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect((await result).warnings.join(' ')).toContain('tardó')
    fail(new Error('tarde'))
    await vi.advanceTimersByTimeAsync(0)
  })

  it('sin nube no avisa de nada', async () => {
    const briefing = await setup(null).run()
    expect(briefing.warnings).toEqual([])
    expect(briefing.greeting).toContain(FULL)
  })
})
