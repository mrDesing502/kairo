import {
  completeTask,
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  taskLogSchema,
  taskSchema,
  type AnyRec,
  type Task,
} from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createApp, type Cloud } from './app.js'

const ASK = '¿Cuánto le tomará? (Enter para saltar)'

/** Lunes 28 de diciembre a la hora de Guatemala dada. */
const at = (time: string) => new Date(`2026-12-28T${time}:00.000-06:00`)

function setup(start = '07:00') {
  let now = at(start)
  let ids = 0
  const syncs: number[] = []
  const store = createMemoryStore()
  const clock = createClock('pc', () => now.getTime())
  const cloud: Cloud = {
    signIn: async () => null,
    syncNow: async () => {
      syncs.push(1)
      return 'al_dia'
    },
    state: () => 'al_dia',
  }
  const open = () =>
    createApp({
      store,
      local: { get: async () => null, set: async () => {} },
      clock,
      cloud,
      queue: null,
      outbox: createMemoryOutbox(),
      sha256: (text) => text,
      device: 'pc',
      now: () => now,
      newId: () => `id-${(ids += 1)}`,
    })
  const app = open()
  const say = async (line: string) => (await app.handle(line)).text
  /** Pasa el tiempo con sus tics. */
  const run = async (minutes: number) => {
    for (let each = 0; each < minutes; each += 1) {
      now = new Date(now.getTime() + 60_000)
      await app.tick()
    }
  }
  const tasks = async () => (await store.list('task')).map((record) => taskSchema.parse(record))
  const task = async (title: string): Promise<Task> => {
    const found = (await tasks()).find((each) => each.fields.title === title)
    if (!found) throw new Error(`Sin tarea ${title}`)
    return found
  }
  const logs = async () => (await store.list('task_log')).map((record) => taskLogSchema.parse(record).fields)
  const add = async (...titles: string[]) => {
    for (const title of titles) {
      await say(`anota ${title}`)
      await say('')
    }
  }
  const login = async () => {
    await say('/entrar')
    await say('a@example.com')
    await say('secreta')
    syncs.length = 0
  }
  return { app, open, store, clock, say, run, tasks, task, logs, add, login, syncs }
}

describe('CLI · cuánto le tomará', () => {
  it.each<[string, number]>([['2 horas', 120], ['45', 45], ['hora y media', 90]])(
    'guarda la tarea y después la duración «%s»',
    async (reply, minutes) => {
      const { say, task } = setup()
      expect(await say('anota informe')).toBe(`Anotado: informe\n${ASK}`)
      expect((await task('informe')).fields.estimateMinutes).toBeNull()
      expect(await say(reply)).toContain('informe')
      expect((await task('informe')).fields.estimateMinutes).toBe(minutes)
    },
  )

  it.each(['', 'n', 'no', 'no sé'])('«%s» salta la pregunta', async (reply) => {
    const { say, task, tasks } = setup()
    await say('anota informe')
    await say(reply)
    expect((await task('informe')).fields.estimateMinutes).toBeNull()
    expect(await tasks()).toHaveLength(1)
  })

  it('otra cosa es una orden nueva y la tarea ya quedó guardada', async () => {
    const { say, tasks } = setup()
    await say('anota informe')
    expect(await say('mis tareas')).toBe('- informe')
    expect(await say('45')).toContain('(s/n)')
    expect(await tasks()).toHaveLength(1)
  })

  it('no pregunta si ya se dijo, y la muestra', async () => {
    const { say, task } = setup()
    expect(await say('anota informe 2 horas')).toBe('Anotado: informe · ~2 h')
    expect((await task('informe')).fields.estimateMinutes).toBe(120)
  })

  it('pregunta también al guardar lo que no entendió', async () => {
    const { say, task } = setup()
    await say('el perro azul')
    expect(await say('s')).toContain(ASK)
    await say('15')
    expect((await task('el perro azul')).fields.estimateMinutes).toBe(15)
  })

  it('cambia la duración, preguntando cuál si hay varias', async () => {
    const { say, task, add } = setup()
    await add('informe de ventas', 'informe de gastos')
    expect(await say('cambia la duración de informe a 30 minutos')).toContain('¿A cuál')
    await say('2')
    expect((await task('informe de gastos')).fields.estimateMinutes).toBe(30)
    expect(await say('pon la duración de ventas en hora y media')).toContain('~1 h 30 min')
  })
})

describe('CLI · tiempo real', () => {
  it('empieza, mide, dice cuánto lleva y para', async () => {
    const { say, run, task, logs, add } = setup()
    await add('informe')
    expect(await say('empiezo informe')).toContain('informe')
    expect((await task('informe')).fields.status).toBe('en_curso')
    await run(10)
    expect(await say('¿cuánto llevo?')).toContain('10 min')
    expect(await say('paro')).toContain('10 min')
    await run(5)
    expect((await task('informe')).fields.status).toBe('en_curso')
    expect(await logs()).toEqual([
      { task: (await task('informe')).id, device: 'pc', start: at('07:00').toISOString(), end: at('07:10').toISOString() },
    ])
    expect(await say('cuánto llevo')).toBe('No estoy contando ninguna tarea.')
    expect(await say('paro')).toBe('No estoy contando ninguna tarea.')
  })

  it('una sola a la vez: empezar otra detiene la anterior; la misma no se reinicia', async () => {
    const { say, run, add, logs } = setup()
    await add('informe', 'correo')
    await say('empiezo informe')
    await run(5)
    expect(await say('empiezo informe')).toContain('Ya estoy contando')
    await run(5)
    expect(await say('empiezo correo')).toMatch(/informe.*10 min/)
    await run(3)
    expect(await say('paro informe')).toContain('correo')
    expect(await say('paro correo')).toContain('3 min')
    expect(await logs()).toHaveLength(2)
  })

  it('al seguir otro día suma lo anterior', async () => {
    const { say, run, add } = setup()
    await add('informe')
    await say('empiezo informe')
    await run(5)
    await say('paro')
    await say('empiezo informe')
    await run(5)
    expect(await say('paro')).toContain('10 min')
  })

  it('en un descanso avisa desde qué hora cuenta y no cuenta antes', async () => {
    const { say, run, add } = setup('08:30')
    await add('informe')
    expect(await say('empiezo informe')).toContain('09:00')
    await run(40)
    expect(await say('cuánto llevo')).toContain('10 min')
  })

  it('no cuenta el enfoque en pausa ni «dame 5 minutos»', async () => {
    const { say, run, add } = setup()
    await add('informe')
    await say('empiezo informe')
    await run(2)
    await say('dame 5 minutos')
    await run(8)
    expect(await say('cuánto llevo')).toContain('5 min')
    await say('pausa el enfoque')
    await run(22)
    expect(await say('cuánto llevo')).toContain('7 min')
  })

  it('al completar dice cuánto tardó y deja de contar', async () => {
    const { say, run, add, logs } = setup()
    await add('informe 2 horas', 'correo')
    await say('empiezo informe')
    await run(60)
    expect(await say('ya terminé informe')).toBe('Hecha: informe\nTardó 50 min (estimaba 2 h)')
    const total = (await logs()).length
    await run(5)
    expect(await logs()).toHaveLength(total)
    expect(await say('cuánto llevo')).toBe('No estoy contando ninguna tarea.')
    expect(await say('ya terminé correo')).toBe('Hecha: correo')
  })

  it('archivarla o completarla en otro equipo también la detiene', async () => {
    const { say, run, add, store, clock, task, logs } = setup()
    await add('informe', 'correo')
    await say('empiezo informe')
    await run(2)
    await say('/archivar informe')
    expect(await say('cuánto llevo')).toBe('No estoy contando ninguna tarea.')

    await say('empiezo correo')
    await run(2)
    const done = completeTask(await task('correo'), clock, at('07:04').toISOString())
    await store.saveLocal(done as unknown as AnyRec)
    const total = (await logs()).length
    await run(3)
    expect(await logs()).toHaveLength(total)
    expect(await say('cuánto llevo')).toBe('No estoy contando ninguna tarea.')
  })

  it('al cerrar Kairo se cierra el tramo y al volver no hay nada corriendo', async () => {
    const { app, open, say, run, add, login, logs, syncs } = setup()
    await login()
    await add('informe')
    await say('empiezo informe')
    syncs.length = 0
    await run(3)
    // Mientras crece, solo se guarda en este equipo.
    expect(syncs).toHaveLength(0)
    await app.close()
    expect(syncs.length).toBeGreaterThan(0)
    expect(await logs()).toHaveLength(1)
    expect((await open().handle('cuánto llevo')).text).toBe('No estoy contando ninguna tarea.')
  })

  it('la siguiente de una repetida conserva la duración y empieza sin tiempo', async () => {
    const { say, run, tasks, logs } = setup()
    await say('anota sacar la basura 10 minutos cada lunes')
    await say('empiezo sacar la basura')
    await run(5)
    expect(await say('ya terminé sacar la basura')).toContain('La próxima: sacar la basura · 2027-01-04')
    const next = (await tasks()).find((each) => each.fields.status !== 'hecha')
    expect(next?.fields).toMatchObject({ status: 'pendiente', estimateMinutes: 10 })
    expect((await logs()).some((log) => log.task === next?.id)).toBe(false)
  })

  it('el cierre del día muestra lo medido por tarea', async () => {
    const { say, run, add } = setup()
    await add('informe')
    expect(await say('/cierre')).not.toContain('Tiempo medido')
    await say('n')
    await say('empiezo informe')
    await run(12)
    expect(await say('/cierre')).toContain('Tiempo medido (1):\n- informe: 12 min')
  })

  it('la ayuda explica el tiempo', async () => {
    const help = await setup().say('/ayuda')
    for (const text of ['empiezo', 'paro', 'cuánto llevo', 'cambia la duración']) expect(help).toContain(text)
  })
})
