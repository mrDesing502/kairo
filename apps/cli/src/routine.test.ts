import { startDay, type Notifier } from '@kairo/agent'
import {
  completeTask,
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  createTask,
  focusLogSchema,
  focusMinutes,
  editTask,
  reopenTask,
  type AnyRec,
  type Device,
  type Store,
  type Task,
  type TaskFields,
} from '@kairo/core'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createApp, type Cloud } from './app.js'
import { createSimulatedClock, isLocalUrl, parseSimulatedStart } from './time.js'

const DAY = '2026-12-28'
const at = (time: string, day = DAY) => new Date(`${day}T${time}.000-06:00`)
const FULL = 'Estoy ingresando a su agenda'

const root = mkdtempSync(join(tmpdir(), 'kairo-rutina-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function memory() {
  const values = new Map<string, string>()
  return {
    store: createMemoryStore(),
    local: {
      get: async (key: string) => values.get(key) ?? null,
      set: async (key: string, value: string) => void values.set(key, value),
    },
  }
}

type Options = { start?: string; disk?: ReturnType<typeof memory>; cloud?: Partial<Cloud>; simulated?: boolean; device?: Device; notifier?: Notifier; day?: string }

function setup({ start = '07:00:00', disk = memory(), cloud, simulated = false, device = 'pc', notifier, day = DAY }: Options = {}) {
  let now = at(start, day)
  let ids = 0
  const syncs: number[] = []
  const { store, local } = disk
  const clock = createClock(device, () => now.getTime())
  const app = createApp({
    store,
    local,
    clock,
    cloud: {
      signIn: async () => null,
      syncNow: async () => {
        syncs.push(1)
        return 'al_dia'
      },
      state: () => 'al_dia',
      ...cloud,
    },
    queue: null,
    outbox: createMemoryOutbox(),
    sha256: (text) => `h${[...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1_000_000_007, 7)}`,
    device,
    notifier,
    now: () => now,
    newId: () => `${start}-${(ids += 1)}`,
    baseDir: root,
    simulation: simulated ? { advance: (ms) => void (now = new Date(now.getTime() + ms)) } : undefined,
  })
  const say = async (line: string) => (await app.handle(line)).text
  const login = async () => {
    await say('/entrar')
    await say('a@example.com')
    await say('secreta')
    syncs.length = 0
  }
  const add = async (title: string, fields: Partial<TaskFields> = {}) => {
    const id = `tarea-${title}`
    const task = createTask({ title, ...fields }, { id, createdAt: at('05:00:00').toISOString(), clock })
    await store.saveLocal(task as unknown as AnyRec)
  }
  const tasks = async () => (await store.list('task')) as unknown as Task[]
  const byTitle = async (title: string) => (await tasks()).find((each) => each.fields.title === title)?.fields
  const goTo = (time: string, on = day) => (now = at(time, on))
  /** El temporizador de 30 segundos hasta la hora dada. */
  const run = async (time: string) => {
    const messages: string[] = []
    const target = at(time, day)
    while (now < target) {
      now = new Date(Math.min(now.getTime() + 30_000, target.getTime()))
      const text = await app.tick()
      if (text) messages.push(text)
    }
    return messages
  }
  return { app, say, login, add, tasks, byTitle, goTo, run, syncs, store, local, disk }
}

const minutes = async (store: Store) =>
  focusMinutes(
    (await store.list('focus_log')).map((record) => focusLogSchema.parse(record)),
    DAY,
  )

describe('CLI · un día completo simulado', () => {
  it('saludo, tres prioridades, enfoque con pausa y permiso, recordatorio y cierre', async () => {
    const { say, add, byTitle, run, store } = setup()
    await add('informe', { priority: 1 })
    await add('llamar al banco', { dueOn: DAY, dueTime: '10:00' })
    await add('correos')
    await add('ordenar fotos')

    const morning = await say('/iniciar-dia')
    expect(morning).toContain(`Buenos días, señor. ${FULL}`)
    expect(morning).toContain('1. informe')
    expect(morning).toContain('2. llamar al banco')
    expect(morning).toContain('3. correos')
    expect(morning).not.toContain('ordenar fotos')
    expect(morning).toContain('¿Empezamos')
    await say('sí')
    expect((await byTitle('informe'))?.topOn).toBe(DAY)
    expect((await byTitle('ordenar fotos'))?.topOn).toBeNull()

    await run('07:05:00')
    await say('pausa el enfoque')
    await run('07:40:00')
    await say('necesito YouTube para GeoReport')
    expect(await run('09:59:30')).toEqual([])
    expect(await run('10:05:00')).toEqual(['Recordatorio (10:00): llamar al banco'])
    await say('ya terminé el informe')
    await run('19:45:00')

    const closing = await say('/cierre')
    // 5 antes de la pausa, 35 alrededor del permiso y tres bloques enteros de 100.
    expect(await minutes(store)).toBe(340)
    expect(closing).toContain('340 min')
    expect(closing).toMatch(/Hecho \(1\):\n- informe/)
    expect(closing).toContain('Pendiente (3):')
    expect(closing).toContain('GeoReport')
    expect(closing).toMatch(/Pasa a mañana:\n- llamar al banco[^\n]*\n- correos/)
    await say('s')
    expect(await byTitle('llamar al banco')).toMatchObject({ topOn: '2026-12-29', dueOn: DAY })
    expect(await byTitle('correos')).toMatchObject({ topOn: '2026-12-29', dueOn: null })
    expect((await byTitle('ordenar fotos'))?.topOn).toBeNull()
  })

  it('el mismo día corre con /ahora, minuto a minuto', async () => {
    const { say, add, store } = setup({ simulated: true })
    await add('llamar al banco', { dueOn: DAY, dueTime: '10:00' })
    await say('/iniciar-dia')
    await say('n')
    const morning = await say('/ahora 10:05')
    expect(morning).toContain('Recordatorio (10:00): llamar al banco')
    expect(morning).toContain('10:05')
    // 07:00–07:20, 07:30–08:20, 09:00–09:50 y 10:00–10:05.
    expect(await minutes(store)).toBe(125)
    expect(await say('/ahora 09:00')).toContain('Solo se avanza')
    expect(await say('/ahora 25:00')).toContain('HH:mm')
  })

  it('/ahora solo existe en el modo de prueba', async () => {
    expect(await setup().say('/ahora 10:00')).toContain('--ahora')
  })
})

describe('CLI · enfoque registrado', () => {
  it('sin /iniciar-dia no se registra nada', async () => {
    const { run, store } = setup()
    await run('07:10:00')
    expect(await store.list('focus_log')).toEqual([])
  })

  it('no sincroniza en cada tic, solo al cerrar un tramo', async () => {
    const { say, login, run, syncs, app } = setup()
    await login()
    await say('/iniciar-dia')
    await app.close()
    syncs.length = 0
    await run('07:10:00')
    expect(syncs).toEqual([])
    await run('07:21:00')
    await app.close()
    expect(syncs.length).toBeGreaterThan(0)
  })

  it('un hueco de más de 2 minutos no cuenta', async () => {
    const { say, run, goTo, app, store } = setup()
    await say('/iniciar-dia')
    await run('07:05:00')
    goTo('07:15:00')
    await app.tick()
    await run('07:20:00')
    expect(await minutes(store)).toBe(10)
  })

  it('al reiniciar sigue contando sin repetir /iniciar-dia ni los recordatorios', async () => {
    const first = setup()
    await first.add('tomar agua', { dueOn: DAY, dueTime: '07:02' })
    await first.say('/iniciar-dia')
    await first.say('n')
    expect(await first.run('07:10:00')).toHaveLength(1)
    await first.app.close()

    const again = setup({ start: '07:11:00', disk: first.disk })
    expect(await again.app.tick()).toBe('')
    expect(await again.run('07:20:00')).toEqual([])
    expect(await minutes(again.store)).toBe(19)
  })

  it('el permiso de un solo destino descuenta', async () => {
    const { say, run, store } = setup()
    await say('/iniciar-dia')
    await run('07:05:00')
    await say('dame youtube')
    await run('07:20:00')
    expect(await minutes(store)).toBe(5)
  })
})

describe('CLI · recordatorios', () => {
  it('avisa lo atrasado desde lo último revisado y solo de este equipo', async () => {
    const { add, app, run } = setup()
    await app.tick()
    await add('mía', { dueOn: DAY, dueTime: '07:01' })
    await add('del teléfono', { dueOn: DAY, dueTime: '07:01', assignee: 'telefono' })
    expect(await run('07:02:00')).toEqual(['Recordatorio (07:01): mía'])
  })

  it('en la Mac salen todas, en pantalla y en una sola notificación por tic', async () => {
    const shown: { title: string; body: string }[] = []
    const { add, app, run } = setup({ device: 'mac', notifier: { show: (notice) => void shown.push(notice), notices: () => [] } })
    await app.tick()
    await add('una', { dueOn: DAY, dueTime: '07:01', assignee: 'telefono' })
    await add('dos', { dueOn: DAY, dueTime: '07:03', assignee: 'pc' })
    await add('tres', { dueOn: DAY, dueTime: '07:03' })
    expect(await run('07:04:00')).toEqual([
      'Recordatorio (07:01): una',
      'Recordatorio (07:03): dos\nRecordatorio (07:03): tres',
    ])
    expect(shown).toEqual([
      { title: 'Recordatorio (07:01)', body: 'una' },
      { title: '2 recordatorios', body: 'dos · tres' },
    ])
  })

  it('un fallo de las notificaciones se ve en la terminal', async () => {
    const pending = ['Avisos: falló.']
    const { app } = setup({ device: 'mac', notifier: { show: () => {}, notices: () => pending.splice(0) } })
    expect(await app.tick()).toBe('Avisos: falló.')
    expect(await app.tick()).toBe('')
  })

  it('no salen mientras se escribe la contraseña y aparecen después', async () => {
    const { say, add, app, goTo } = setup()
    await app.tick()
    await add('secreta', { dueOn: DAY, dueTime: '07:01' })
    await say('/entrar')
    await say('a@example.com')
    goTo('07:02:00')
    expect(await app.tick()).toBe('')
    await say('clave')
    expect(await app.tick()).toContain('secreta')
  })

  it('quita los caracteres de control', async () => {
    const { add, app, goTo } = setup()
    await app.tick()
    await add('a\u001b[2Jb', { dueOn: DAY, dueTime: '07:01' })
    goTo('07:02:00')
    expect(await app.tick()).not.toContain('\u001b')
  })

  it('un tic no se cruza con una orden en curso', async () => {
    let release: () => void = () => {}
    const waiting = new Promise<void>((resolve) => (release = resolve))
    const { say, login, add, app, goTo } = setup({
      cloud: {
        claimDay: async () => {
          await waiting
          return true
        },
      },
    })
    await login()
    await app.tick()
    await add('pronto', { dueOn: DAY, dueTime: '07:01' })
    const started = say('/iniciar-dia')
    goTo('07:02:00')
    expect(await app.tick()).toBe('')
    release()
    expect(await started).toContain(FULL)
    expect(await app.tick()).toContain('pronto')
  })
})

describe('CLI · /iniciar-dia y /prioridades', () => {
  it('reclama el día en la nube con el equipo', async () => {
    const claims: string[] = []
    const { say, login } = setup({
      cloud: { claimDay: async (day, device) => claims.push(`${day} ${device}`) === 0 },
    })
    await login()
    expect(await say('/iniciar-dia')).not.toContain(FULL)
    expect(claims).toEqual([`${DAY} pc`])
  })

  it('sin sesión avisa', async () => {
    expect(await setup().say('/iniciar-dia')).toContain('/entrar')
  })

  it('startDay se exporta para las apps', () => {
    expect(startDay).toBeTypeOf('function')
  })

  it('contestar «n» no marca prioridades; /prioridades las propone y luego las muestra', async () => {
    const { say, add, byTitle } = setup()
    for (const title of ['a', 'b', 'c', 'd']) await add(title)
    await say('/iniciar-dia')
    await say('n')
    expect((await byTitle('a'))?.topOn).toBeNull()
    const proposal = await say('/prioridades')
    expect(proposal).toContain('¿Empezamos')
    expect(proposal).not.toContain('4. ')
    await say('si')
    const today = await say('/prioridades')
    expect(today).toContain('Prioridades de hoy')
    expect(today).not.toContain('¿Empezamos')
    expect(today).not.toContain('- d')
  })

  it('sin tareas no pregunta', async () => {
    const { say } = setup()
    expect(await say('/prioridades')).toContain('No hay tareas pendientes')
  })

  it('la ayuda incluye la rutina', async () => {
    const help = await setup().say('/ayuda')
    for (const text of ['/iniciar-dia', '/sugerencias', '/prioridades', '/cierre']) expect(help).toContain(text)
  })
})

describe('CLI · /sugerencias', () => {
  const folder = join(root, 'geo report')
  mkdirSync(join(folder, 'docs'), { recursive: true })
  const plan = join(folder, 'docs', 'PLAN.md')
  const content = '# Plan\r\n- [ ] **uno**\r\n- [x] hecho\r\n- [ ] dos\r\n- [ ] tres\r\n'
  writeFileSync(plan, content)

  it('lee, acepta y descarta sin tocar el archivo ni revivir nada', async () => {
    const { say, tasks } = setup()
    const read = await say(`/sugerencias leer ${plan}`)
    expect(read).toContain('1. uno · geo report')
    expect(read).toContain('3. tres · geo report')
    expect(read).not.toContain('hecho')

    expect(await say('/sugerencias aceptar 1')).toContain('uno')
    expect(await say('/sugerencias descartar 2')).toContain('dos')
    // Los números siguen siendo los de la lista mostrada.
    expect(await say('/sugerencias aceptar 3')).toContain('tres')
    expect(await say('/sugerencias aceptar 1')).toContain('Ya')
    expect(await say('/sugerencias aceptar 2')).toContain('descartada')
    expect(await say('/sugerencias aceptar 9')).toContain('del 1 al 3')
    expect((await tasks()).map((each) => each.fields.title)).toEqual(['uno', 'tres'])

    expect(await say(`/sugerencias leer ${plan}`)).toContain('No hay sugerencias nuevas')
    expect(readFileSync(plan, 'utf8')).toBe(content)
  })

  it('admite @proyecto, rutas relativas y entre comillas', async () => {
    const { say } = setup()
    expect(await say('/sugerencias leer "geo report/docs/PLAN.md" @otro')).toContain('1. uno · otro')
  })

  it('pide la lista antes de elegir y explica lo que no puede leer', async () => {
    const { say } = setup()
    expect(await say('/sugerencias aceptar 1')).toContain('/sugerencias')
    expect(await say('/sugerencias leer no-existe.md')).toContain('No pude leer')
    expect(await say('/sugerencias leer geo report')).toContain('No pude leer')
    expect(await say('/sugerencias borrar 1')).toContain('/sugerencias leer')
    expect(await say('/sugerencias')).toContain('No hay sugerencias nuevas')
  })
})

describe('modo de hora simulada', () => {
  it('lee la hora de Guatemala y rechaza lo que no existe', () => {
    expect(parseSimulatedStart('2026-12-28T07:00').toISOString()).toBe('2026-12-28T13:00:00.000Z')
    for (const bad of ['2026-02-30T07:00', '2026-12-28T24:00', '2026-12-28', 'hoy']) {
      expect(() => parseSimulatedStart(bad)).toThrow('YYYY-MM-DDTHH:mm')
    }
  })

  it('avanza con el reloj real', () => {
    let real = 5000
    const clock = createSimulatedClock(at('07:00:00'), () => real)
    real += 1500
    expect(clock.now()).toEqual(new Date(at('07:00:00').getTime() + 1500))
    clock.advance(60_000)
    expect(clock.now()).toEqual(new Date(at('07:01:00').getTime() + 1500))
  })

  it('solo admite una nube local', () => {
    expect(isLocalUrl('http://127.0.0.1:54321')).toBe(true)
    expect(isLocalUrl('http://localhost:54321')).toBe(true)
    expect(isLocalUrl('https://abc.supabase.co')).toBe(false)
    expect(isLocalUrl('https://127.0.0.1.example.com')).toBe(false)
  })
})

describe('CLI · avisos anticipados y posponer', () => {
  const TOMORROW = '2026-12-29'
  const ten = { dueOn: DAY, dueTime: '10:00' }

  it('anticipado, en 10 minutos, la hora y mañana, sin mover la fecha', async () => {
    const shown: { title: string; body: string }[] = []
    const { say, byTitle, run, app, goTo } = setup({ notifier: { show: (notice) => void shown.push(notice), notices: () => [] } })
    await app.tick()
    const created = await say('recuérdame llamar a Ana hoy a las 10, 15 minutos antes')
    expect(created).toContain('llamar a Ana · 2026-12-28 10:00 · avisa 15 min antes')
    expect(await run('09:45:00')).toEqual(['Recordatorio (09:45): llamar a Ana, a las 10:00'])
    expect(shown).toEqual([{ title: 'Recordatorio (09:45)', body: 'llamar a Ana, a las 10:00' }])
    expect(await say('en 10 minutos')).toBe('Te aviso de nuevo a las 09:55: llamar a Ana')
    expect(await run('09:55:00')).toEqual(['Recordatorio (09:55): llamar a Ana, a las 10:00'])
    expect(await run('10:00:00')).toEqual(['Recordatorio (10:00): llamar a Ana'])
    const tomorrow = await say('mañana')
    expect(tomorrow).toContain('Te aviso de nuevo mañana a las 10:00: llamar a Ana')
    expect(tomorrow).toContain('fecha de la tarea no cambia')
    expect(await run('23:00:00')).toEqual([])
    goTo('23:59:00')
    await app.tick()
    goTo('09:59:00', TOMORROW)
    expect(await app.tick()).toBe('')
    goTo('10:00:00', TOMORROW)
    expect(await app.tick()).toBe('Recordatorio (10:00): llamar a Ana')
    expect((await byTitle('llamar a Ana'))?.dueOn).toBe(DAY)
  })

  it('lo pospuesto sale al día siguiente y sobrevive a un reinicio', async () => {
    const first = setup({ start: '09:59:00' })
    await first.app.tick()
    await first.add('banco', ten)
    await first.run('10:00:00')
    await first.say('recuérdamelo mañana')
    await first.app.close()

    const again = setup({ start: '10:01:00', disk: first.disk })
    expect(await again.app.tick()).toBe('')
    again.goTo('23:59:00')
    await again.app.tick()
    const next = setup({ start: '09:59:00', disk: first.disk, day: TOMORROW })
    expect(await next.app.tick()).toBe('')
    next.goTo('10:00:00', TOMORROW)
    expect(await next.app.tick()).toBe('Recordatorio (10:00): banco')
    expect((await next.byTitle('banco'))?.dueOn).toBe(DAY)
  })

  it('con varios avisos a la vez pregunta cuál', async () => {
    const { say, add, run, app, byTitle } = setup({ start: '09:59:00' })
    await app.tick()
    await add('uno', ten)
    await add('dos', ten)
    await run('10:00:00')
    const question = await say('en 10 minutos')
    expect(question).toContain('¿Cuál quieres posponer?')
    expect(question).toContain('2. dos')
    expect(await say('2')).toBe('Te aviso de nuevo a las 10:10: dos')
    expect((await byTitle('uno'))?.snoozedUntil).toBeUndefined()
    expect(await run('10:10:00')).toEqual(['Recordatorio (10:10): dos'])
    // El último grupo mostrado es ya solo «dos».
    expect(await say('pospón 5 minutos')).toBe('Te aviso de nuevo a las 10:15: dos')
  })

  it('por nombre: una, varias o ninguna; si ya no está pendiente lo dice', async () => {
    const { say, add, byTitle } = setup({ start: '23:55:00' })
    await add('pagar la luz')
    await add('pagar el agua')
    expect(await say('pospón volar 10 minutos')).toContain('No encontré')
    const answer = await say('pospón la luz 10 minutos')
    // Cruza la medianoche: se dice «mañana» por la fecha real.
    expect(answer).toContain('Te aviso de nuevo mañana a las 00:05: pagar la luz')
    expect(answer).toContain('fecha de la tarea no cambia')
    expect((await byTitle('pagar la luz'))?.snoozedUntil).toBe(at('00:05:00', TOMORROW).toISOString())
    expect(await say('aplaza pagar mañana')).toContain('¿Cuál quieres posponer?')
    await say('ya terminé pagar el agua')
    await say('aplaza pagar 10 minutos')
    await add('pagar gas')
    expect(await say('aplaza pagar 10 minutos')).toContain('1.')
  })

  it('una tarea terminada entre la pregunta y la respuesta no se pospone', async () => {
    const { say, add, tasks, store, byTitle } = setup()
    await add('pagar la luz')
    await add('pagar el agua')
    await say('pospón pagar 10 minutos')
    for (const task of await tasks()) {
      const done = completeTask(task, createClock('mac', () => Date.now()), at('07:00:00').toISOString())
      await store.saveLocal(done as unknown as AnyRec)
    }
    expect(await say('1')).toBe('Esa tarea ya no está pendiente.')
    expect((await byTitle('pagar la luz'))?.snoozedUntil).toBeUndefined()
  })

  it('completada no avisa', async () => {
    const { say, add, run, app } = setup()
    await app.tick()
    await add('banco', { dueOn: DAY, dueTime: '07:30', remindBefore: 15 })
    await say('pospón banco 40 minutos')
    await say('ya terminé banco')
    expect(await run('08:00:00')).toEqual([])
  })

  it('sin recordatorio reciente: «mañana» pregunta como antes y con verbo explica cómo nombrarla', async () => {
    const { say, tasks } = setup()
    expect(await say('mañana')).toBe('No entendí. ¿Lo guardo como tarea? (s/n)')
    await say('n')
    expect(await say('en 10 minutos')).toBe('No entendí. ¿Lo guardo como tarea? (s/n)')
    await say('n')
    for (const line of ['pospónlo 10 minutos', 'recuérdame mañana']) {
      expect(await say(line)).toContain('pospón pagar la luz 10 minutos')
    }
    expect(await tasks()).toEqual([])
  })

  it('«avísame antes» guarda el aviso solo en tareas con hora', async () => {
    const { say, add, byTitle, run, app } = setup({ start: '09:00:00' })
    await app.tick()
    await add('banco', ten)
    await add('correos', { dueOn: DAY })
    await add('tarde', { dueOn: DAY, dueTime: '09:05' })
    expect(await say('avísame 15 minutos antes')).toContain('avísame 15 minutos antes de')
    expect(await say('avísame 15 minutos antes de correos')).toContain('no tiene hora')
    expect((await byTitle('correos'))?.remindBefore).toBeUndefined()
    expect(await say('avísame 15 minutos antes de tarde')).toContain('ya pasó')
    const answer = await say('avísame 15 minutos antes del banco')
    expect(answer).toContain('15 min antes')
    expect(answer).not.toContain('ya pasó')
    expect((await byTitle('banco'))?.remindBefore).toBe(15)
    expect(await run('09:45:00')).toEqual(['Recordatorio (09:05): tarde', 'Recordatorio (09:45): banco, a las 10:00'])
  })

  it('«avísame antes» con varias pregunta cuál', async () => {
    const { say, add, byTitle } = setup()
    await add('llamar a Ana', ten)
    await add('llamar a Luis', ten)
    expect(await say('avísame una hora antes de llamar')).toContain('¿De cuál')
    await say('2')
    expect((await byTitle('llamar a Luis'))?.remindBefore).toBe(60)
  })

  it('el aviso anticipado dice si la tarea es mañana', async () => {
    const { add, app, run } = setup({ start: '23:00:00' })
    await app.tick()
    await add('vuelo', { dueOn: TOMORROW, dueTime: '00:10', remindBefore: 20 })
    expect(await run('23:50:00')).toEqual(['Recordatorio (23:50): vuelo, mañana a las 00:10'])
  })

  it('la ayuda explica los avisos', async () => {
    const help = await setup().say('/ayuda')
    expect(help).toContain('minutos antes')
    expect(help).toContain('pospón')
  })
})

describe('CLI · tareas que se repiten', () => {
  it('avisa antes, se pospone y al completarla aparece la de la semana siguiente', async () => {
    const NEXT = '2027-01-04'
    const { say, run, app, goTo, tasks } = setup()
    await app.tick()
    expect(await say('anota sacar la basura cada lunes a las 8, 15 minutos antes')).toBe(
      'Anotado: sacar la basura · 2026-12-28 08:00 · avisa 15 min antes · se repite cada semana\n¿Cuánto le tomará? (Enter para saltar)',
    )
    expect(await run('07:45:00')).toEqual(['Recordatorio (07:45): sacar la basura, a las 08:00'])
    expect(await say('en 10 minutos')).toBe('Te aviso de nuevo a las 07:55: sacar la basura')
    expect(await run('07:55:00')).toEqual(['Recordatorio (07:55): sacar la basura, a las 08:00'])
    expect(await say('ya terminé sacar la basura')).toBe(
      `Hecha: sacar la basura\nLa próxima: sacar la basura · ${NEXT} 08:00 · avisa 15 min antes · se repite cada semana`,
    )
    const following = (await tasks()).find((task) => task.fields.status === 'pendiente')
    expect(following?.fields.dueOn).toBe(NEXT)
    expect(following?.fields).not.toHaveProperty('snoozedUntil')

    goTo('07:00:00', NEXT)
    await app.tick()
    goTo('07:45:00', NEXT)
    expect(await app.tick()).toBe('Recordatorio (07:45): sacar la basura, a las 08:00')
  })

  it('reabrir y volver a completar no toca la siguiente', async () => {
    const { say, add, tasks, store } = setup()
    await add('regar', { dueOn: DAY, repeat: { every: 'dia' } })
    await say('ya terminé regar')
    const [first, following] = await tasks()
    if (!first || !following) throw new Error('faltan tareas')
    await store.saveLocal(editTask(following, { title: 'regar más' }, createClock('mac', () => Date.now())) as unknown as AnyRec)
    await store.saveLocal(reopenTask(first, createClock('mac', () => Date.now())) as unknown as AnyRec)
    expect(await say('ya terminé regar')).toContain('1.')
    expect(await say('1')).toContain('Hecha: regar')
    expect((await tasks()).map((task) => task.fields.title).sort()).toEqual(['regar', 'regar más'])
  })

  it('guarda primero la siguiente: un corte no pierde la serie ni duplica', async () => {
    const disk = memory()
    const { say, add, tasks } = setup({ disk })
    await add('regar', { dueOn: DAY, repeat: { every: 'dia' } })
    const save = disk.store.saveLocal.bind(disk.store)
    let calls = 0
    disk.store.saveLocal = async (record) => {
      if ((calls += 1) === 2) throw new Error('corte')
      return save(record)
    }
    await expect(say('ya terminé regar')).rejects.toThrow('corte')
    expect((await tasks()).map((task) => task.fields.status)).toEqual(['pendiente', 'pendiente'])
    await say('ya terminé regar')
    await say('1')
    expect(await tasks()).toHaveLength(2)
  })

  it('archivar termina la serie y lo dice', async () => {
    const { say, add, tasks } = setup()
    await add('regar', { dueOn: DAY, repeat: { every: 'dia' } })
    expect(await say('/archivar regar')).toBe('Archivada: regar\nYa no se repetirá.')
    expect(await tasks()).toHaveLength(1)
  })

  it('la ayuda trae un ejemplo', async () => {
    expect(await setup().say('/ayuda')).toContain('cada lunes')
  })
})
