import { createClock, createMemoryStore, createTask, type SyncState, type Task } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createApp, type Cloud } from './app.js'

// 27 de diciembre, 23:30 en Guatemala; en UTC ya es 28.
const NOW = new Date('2026-12-28T05:30:00.000Z')

function fakeCloud(overrides: Partial<Cloud> = {}) {
  const log: string[] = []
  let state: SyncState = 'al_dia'
  const cloud: Cloud = {
    async signIn(email, password) {
      log.push(`entrar ${email} ${password}`)
      return null
    },
    async syncNow() {
      log.push('sync')
      return state
    },
    state: () => state,
    ...overrides,
  }
  return { cloud, log, setState: (next: SyncState) => (state = next) }
}

function setup(cloud: Cloud | null = null) {
  const store = createMemoryStore()
  const clock = createClock('pc', () => NOW.getTime())
  let ids = 0
  const app = createApp({ store, clock, cloud, device: 'pc', now: () => NOW, newId: () => `id${(ids += 1)}` })
  const say = async (line: string) => (await app.handle(line)).text
  const tasks = async () => (await store.list('task')) as unknown as Task[]
  const add = async (title: string, fields: Partial<Task['fields']> = {}) => {
    const task = createTask({ title, ...fields }, { id: `id${(ids += 1)}`, createdAt: NOW.toISOString(), clock })
    await store.saveLocal(task as unknown as Parameters<typeof store.saveLocal>[0])
  }
  return { app, store, say, tasks, add }
}

async function login(say: (line: string) => Promise<string>) {
  await say('/entrar')
  await say('a@example.com')
  return say('secreta')
}

describe('CLI · tareas', () => {
  it('crea una tarea desde texto libre', async () => {
    const { say, tasks } = setup()
    expect(await say('anota comprar café mañana')).toContain('comprar café')
    const [task] = await tasks()
    expect(task?.fields).toMatchObject({ title: 'comprar café', dueOn: '2026-12-28', status: 'pendiente' })
  })

  it('dice qué sigue', async () => {
    const { say, add } = setup()
    expect(await say('qué sigue')).toContain('No hay')
    await add('Lavar')
    await add('Pagar luz', { dueOn: '2026-12-27' })
    expect(await say('qué sigue')).toContain('Pagar luz')
  })

  it('lista hoy según Guatemala y lista todas', async () => {
    const { say, add } = setup()
    await add('Vence hoy', { dueOn: '2026-12-27' })
    await add('Vence mañana', { dueOn: '2026-12-28' })
    await add('Prioridad', { topOn: '2026-12-27' })
    await add('Del teléfono', { assignee: 'telefono' })
    const today = await say('qué tengo para hoy')
    expect(today).toContain('Vence hoy')
    expect(today).toContain('Prioridad')
    expect(today).not.toContain('Vence mañana')
    for (const line of ['/lista', 'mis tareas']) {
      const all = await say(line)
      expect(all).toContain('Vence mañana')
      expect(all).toContain('Del teléfono')
    }
  })

  it('completa la única coincidencia', async () => {
    const { say, add, tasks } = setup()
    await add('Llamar a Ana')
    expect(await say('ya terminé llamar a Ana')).toContain('Llamar a Ana')
    expect((await tasks())[0]?.fields).toMatchObject({ status: 'hecha', doneAt: NOW.toISOString() })
  })

  it('si hay varias coincidencias pregunta cuál por número', async () => {
    const { say, add, tasks } = setup()
    await add('Llamar a Ana')
    await add('Llamar a Luis')
    const question = await say('completa la tarea llamar')
    expect(question).toContain('1.')
    expect(question).toContain('2.')
    expect(await say('9')).toContain('número')
    await say('2')
    const statuses = (await tasks()).map((t) => [t.fields.title, t.fields.status])
    expect(statuses).toContainEqual(['Llamar a Luis', 'hecha'])
    expect(statuses).toContainEqual(['Llamar a Ana', 'pendiente'])
  })

  it('una pregunta pendiente se cancela con otra orden', async () => {
    const { say, add, tasks } = setup()
    await add('Llamar a Ana')
    await add('Llamar a Luis')
    await say('completa la tarea llamar')
    expect(await say('/lista')).toContain('Llamar a Ana')
    await say('1')
    expect((await tasks()).every((t) => t.fields.status === 'pendiente')).toBe(true)
  })

  it('si no hay coincidencias lo dice', async () => {
    const { say } = setup()
    expect(await say('completa la tarea volar')).toContain('No encontré')
    expect(await say('/archivar volar')).toContain('No encontré')
  })

  it('archiva', async () => {
    const { say, add, tasks } = setup()
    await add('Vieja')
    expect(await say('/archivar')).toContain('/archivar')
    await say('/archivar vieja')
    expect((await tasks())[0]?.fields.status).toBe('archivada')
  })

  it('lo desconocido pregunta si se guarda como tarea', async () => {
    const { say, tasks } = setup()
    expect(await say('el perro azul')).toContain('(s/n)')
    await say('n')
    expect(await tasks()).toEqual([])
    await say('el perro azul')
    await say('sí')
    expect((await tasks())[0]?.fields.title).toBe('el perro azul')
  })

  it('no ofrece guardar un texto demasiado largo', async () => {
    const { say } = setup()
    expect(await say('x'.repeat(600))).toContain('largo')
  })

  it('enfoque y permiso aún no están', async () => {
    const { say } = setup()
    expect(await say('termina el enfoque')).toContain('todavía')
    expect(await say('dame 5 minutos')).toContain('todavía')
  })

  it('ayuda, comando desconocido, línea vacía y salir', async () => {
    const { app, say } = setup()
    expect(await say('/ayuda')).toContain('/entrar')
    expect(await say('/nada')).toContain('/ayuda')
    expect(await say('   ')).toBe('')
    expect((await app.handle('/salir')).exit).toBe(true)
  })

  it('omite las tareas que no se pueden leer y dice cuántas son', async () => {
    const { say, add, store } = setup()
    await add('Buena')
    await store.saveLocal({ kind: 'task', id: 'rara', createdAt: NOW.toISOString(), fields: {}, stamps: {} })
    const all = await say('/lista')
    expect(all).toContain('Buena')
    expect(all).toContain('omití 1 tarea guardada')
  })
})

describe('CLI · cuenta y sincronización', () => {
  it('sin Supabase funciona en local y lo dice', async () => {
    const { say } = setup()
    expect(await say('/entrar')).toContain('Supabase')
    expect(await say('/sync')).toContain('Supabase')
    expect(await say('/estado')).toContain('solo en este equipo')
  })

  it('/sync sin haber entrado pide /entrar', async () => {
    const { cloud, log } = fakeCloud()
    const { say } = setup(cloud)
    expect(await say('/sync')).toContain('/entrar')
    expect(log).toEqual([])
  })

  it('pide correo y contraseña sin eco', async () => {
    const { cloud, log } = fakeCloud()
    const { app, say } = setup(cloud)
    expect((await app.handle('/entrar')).hidden).toBeFalsy()
    expect((await app.handle('a@example.com')).hidden).toBe(true)
    expect(await say(' /clave con espacios ')).toContain('Al día')
    expect(log).toEqual(['entrar a@example.com  /clave con espacios ', 'sync'])
  })

  it('si no puede entrar lo dice y no sincroniza', async () => {
    const { cloud, log } = fakeCloud({ signIn: async () => 'Correo o contraseña incorrectos.' })
    const { say } = setup(cloud)
    expect(await login(say)).toBe('Correo o contraseña incorrectos.')
    await say('anota algo')
    await say('/sync')
    expect(log).toEqual([])
  })

  it('con sesión sincroniza tras cada cambio sin bloquear', async () => {
    let finish = () => {}
    let calls = 0
    const { cloud } = fakeCloud({
      syncNow: () => {
        calls += 1
        return calls === 2 ? new Promise((resolve) => (finish = () => resolve('al_dia'))) : Promise.resolve('al_dia')
      },
    })
    const { app, say, store } = setup(cloud)
    await login(say)
    // La respuesta llega aunque la sincronización siga en curso.
    expect(await say('anota algo')).toContain('algo')
    expect(calls).toBe(2)
    let closed = false
    const closing = app.close().then(() => (closed = true))
    await Promise.resolve()
    expect(closed).toBe(false)
    await store.markSent(await store.pending(10))
    finish()
    await closing
    expect(calls).toBe(2)
  })

  it('si quedó algo pendiente tras sincronizar, repite una vez', async () => {
    const { cloud, log } = fakeCloud()
    const { app, say } = setup(cloud)
    await login(say)
    log.length = 0
    await say('anota algo')
    await app.close()
    expect(log).toEqual(['sync', 'sync'])
  })

  it('/sync y /estado cuentan lo que pasa', async () => {
    const { cloud, setState } = fakeCloud()
    const { say, store } = setup(cloud)
    await login(say)
    setState('sin_conexion')
    expect(await say('/sync')).toContain('Sin conexión')
    await say('anota algo')
    await store.applyRemote([], 1, ['basura'])
    const status = await say('/estado')
    expect(status).toContain('Sin conexión')
    expect(status).toContain('Pendientes de enviar: 1')
    expect(status).toContain('Apartados: 1')
  })
})

describe('CLI · terminal', () => {
  it('no deja que un título meta órdenes de control en la terminal', async () => {
    const { say, add } = setup()
    await add('Pagar\u001b[2J luz')
    expect(await say('/lista')).not.toContain('\u001b')
    expect(await say('completa la tarea pagar')).not.toContain('\u001b')
  })
})
