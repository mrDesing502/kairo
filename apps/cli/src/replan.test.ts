import { createClock, createMemoryOutbox, createMemoryStore, createTask, editTask, taskSchema, type AnyRec, type TaskFields } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createApp, type Cloud } from './app.js'

const KEY = 'plan.reference'
const ACCEPT = 'Para aceptarlo: di «reajusta mi día» (o /plan reajustar)'

/** Lunes 28 de diciembre a la hora de Guatemala dada. */
const at = (time: string) => new Date(`2026-12-28T${time}:00.000-06:00`)

function setup(start = '06:00') {
  let now = at(start)
  let ids = 0
  const store = createMemoryStore()
  const saved = new Map<string, string>()
  const clock = createClock('pc', () => now.getTime())
  const cloud: Cloud = { signIn: async () => null, syncNow: async () => 'al_dia', state: () => 'al_dia' }
  const open = () =>
    createApp({
      store,
      local: {
        get: async (key) => saved.get(key) ?? null,
        set: async (key, value) => void saved.set(key, value),
      },
      clock,
      cloud,
      queue: null,
      outbox: createMemoryOutbox(),
      sha256: (text) => text,
      device: 'pc',
      now: () => now,
      newId: () => `id-${String((ids += 1)).padStart(3, '0')}`,
    })
  const app = open()
  const say = async (line: string) => (await app.handle(line)).text
  const add = async (...titles: string[]) => {
    for (const title of titles) {
      await say(`anota ${title}`)
      await say('')
    }
  }
  /** Una tarea llegada de otro equipo, con lo que no se puede decir en una frase. */
  const arrive = async (title: string, patch: Partial<TaskFields> = {}) => {
    const draft = { title, estimateMinutes: 20, ...patch }
    const task = createTask(draft, { id: title, createdAt: now.toISOString(), clock })
    await store.saveLocal(task as unknown as AnyRec)
  }
  /** Pasa el tiempo con sus tics y junta lo que Kairo mostró. */
  const run = async (until: string) => {
    const shown: string[] = []
    while (now < at(until)) {
      now = new Date(now.getTime() + 60_000)
      const text = await app.tick()
      if (text) shown.push(text)
    }
    return shown
  }
  const tasks = async () => (await store.list('task')).map((record) => taskSchema.parse(record))
  return { say, add, arrive, run, store, saved, open, app, tasks, clock }
}

async function planned() {
  const kairo = setup()
  await kairo.add('informe 30 minutos', 'facturas 20 minutos')
  await kairo.say('/plan')
  return kairo
}

const LATE = `Vas 10 min tarde con «informe». Si reajusto, «informe» pasa a las 07:10 y «facturas» pasa a las 07:50. ${ACCEPT}`

describe('CLI · reajuste del plan', () => {
  it('avisa del atraso una sola vez, también tras reiniciar', async () => {
    const { run, open } = await planned()
    expect(await run('07:09')).toEqual([])
    expect(await run('07:10')).toEqual([LATE])
    expect(await run('07:19')).toEqual([])
    expect(await open().tick()).toBe('')
  })

  it('no avisa de lo completado a tiempo', async () => {
    const { run, say } = await planned()
    await run('06:55')
    await say('ya terminé informe')
    await say('ya terminé facturas')
    expect(await run('08:00')).toEqual([])
  })

  it('avisa si una pausa quita tiempo, junto con lo urgente llegado', async () => {
    const { run, say, arrive } = await planned()
    await run('06:40')
    await arrive('caída del servidor', { priority: 1 })
    await say('pausa el enfoque')
    const [notice] = await run('06:41')
    expect(notice).toBe(
      'Hoy te quedan 14 min menos de enfoque. Llegó algo urgente: «caída del servidor». ' +
        'Si reajusto, «caída del servidor» entra a las 06:55, «informe» pasa a las 07:30 y «facturas» pasa a las 08:00. ' +
        ACCEPT,
    )
    expect(await run('06:50')).toEqual([])
  })

  it('recorta una lista larga de cambios', async () => {
    const kairo = setup()
    await kairo.add('uno 10 minutos', 'dos 10 minutos', 'tres 10 minutos', 'cuatro 10 minutos', 'cinco 10 minutos')
    await kairo.say('/plan')
    await kairo.arrive('u', { priority: 1 })
    expect(await kairo.app.tick()).toBe(
      'Llegó algo urgente: «u». Si reajusto, «u» entra a las 06:30, «uno» pasa a las 06:50, «dos» pasa a las 07:00 y 3 más. ' + ACCEPT,
    )
  })

  it('sin /plan, con la referencia corrupta o de ayer no avisa', async () => {
    const kairo = setup()
    await kairo.add('informe 30 minutos')
    await kairo.arrive('urgente', { priority: 1 })
    expect(await kairo.run('08:00')).toEqual([])
    await kairo.say('/plan')
    const ref = kairo.saved.get(KEY) ?? ''
    expect(ref).toContain('2026-12-28')
    await kairo.arrive('otra', { priority: 1 })
    for (const broken of ['{', '{"day":"2026-12-28"}', ref.replaceAll('2026-12-28', '2026-12-27')]) {
      kairo.saved.set(KEY, broken)
      expect(await kairo.app.tick()).toBe('')
      expect(await kairo.say('/plan reajustar')).toBe('Primero usa /plan: hoy no hay un plan que reajustar.')
    }
  })

  it('si no se acepta, la referencia sigue; al aceptarlo se guarda y muestra el nuevo', async () => {
    const { run, say, saved, tasks } = await planned()
    const before = saved.get(KEY) ?? ''
    await run('07:10')
    expect(JSON.parse(saved.get(KEY) ?? '').pieces).toEqual(JSON.parse(before).pieces)
    const data = JSON.stringify(await tasks())
    expect(await say('/plan reajustar')).toContain('  07:10–07:20 informe (1 de 2)\n  07:30–07:50 informe (2 de 2)\n  07:50–08:10 facturas')
    expect(JSON.stringify(await tasks())).toBe(data)
    expect(await run('07:59')).toEqual([])
    expect(await run('08:00')).toEqual([expect.stringContaining('Vas 10 min tarde con «informe».')])
  })

  it('un argumento desconocido no toca la referencia', async () => {
    const { say, saved } = await planned()
    const before = saved.get(KEY)
    expect(await say('/plan otra cosa')).toBe('Usa /plan, /plan reajustar o /plan proponer.')
    expect(saved.get(KEY)).toBe(before)
    expect(await say('/ayuda')).toContain('/plan [reajustar]')
  })

  it('en día libre avisa de la pérdida y reajustar responde como /plan', async () => {
    const { run, say, saved } = await planned()
    await say('día libre')
    const [notice] = await run('06:01')
    expect(notice).toBe('Hoy te quedan 6 h 40 min menos de enfoque. Es día libre: el plan de hoy ya no cuenta.')
    const before = saved.get(KEY)
    expect(await say('/plan reajustar')).toBe('Hoy es día libre: no reparto tareas.')
    expect(saved.get(KEY)).toBe(before)
  })

  it('con la contraseña a medio escribir no avisa ni lo da por avisado', async () => {
    const { say, run, app, saved } = await planned()
    await say('/entrar')
    await say('a@example.com')
    const before = saved.get(KEY)
    expect(await run('07:10')).toEqual([])
    expect(saved.get(KEY)).toBe(before)
    await say('secreta')
    expect(await app.tick()).toContain('Vas 10 min tarde con «informe».')
  })

  it('si no se puede calcular, los recordatorios salen igual', async () => {
    const { run, say, store } = await planned()
    await say('recuérdame llamar a Ana hoy a las 6:05 de la mañana')
    const list = store.list.bind(store)
    store.list = async (table) => {
      if (table === 'task_log') throw new Error('disco')
      return list(table)
    }
    expect(await run('06:05')).toEqual(['Recordatorio (06:05): llamar a Ana'])
  })

  it('cambiar una tarea a urgente también avisa', async () => {
    const { app, tasks, store, clock } = await planned()
    const facturas = (await tasks()).find((each) => each.fields.title === 'facturas')
    if (!facturas) throw new Error('Sin tarea facturas')
    await store.saveLocal(editTask(facturas, { priority: 1 }, clock) as unknown as AnyRec)
    expect(await app.tick()).toContain('Llegó algo urgente: «facturas».')
  })
})
