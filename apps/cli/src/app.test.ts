import {
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  createOrder,
  createTask,
  payloadHash,
  QueueError,
  RemoteError,
  type Approval,
  type Order,
  type OrderQueue,
  type SyncState,
  type Task,
  wallClock,
  type Device,
} from '@kairo/core'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandProof, deriveCommandKey, deriveSessionKey, saidYes, sessionProof } from '@kairo/agent'
import { describe, expect, it } from 'vitest'
import { createApp, type AppDeps, type Cloud } from './app.js'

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

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`

const noLocal = { get: async () => null, set: async () => {} }

function memoryLocal() {
  const values = new Map<string, string>()
  return { values, get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }
}

function setup(cloud: Cloud | null = null, queue: OrderQueue | null = null, device: Device = 'pc', local: AppDeps['local'] = noLocal) {
  const outbox = createMemoryOutbox()
  const store = createMemoryStore()
  const clock = createClock('pc', () => NOW.getTime())
  let ids = 0
  const app = createApp({
    store, local, clock, cloud, queue, outbox, sha256, device, now: () => NOW, newId: () => uuid((ids += 1)),
  })
  const say = async (line: string) => (await app.handle(line)).text
  const tasks = async () => (await store.list('task')) as unknown as Task[]
  const add = async (title: string, fields: Partial<Task['fields']> = {}) => {
    const task = createTask({ title, ...fields }, { id: `id${(ids += 1)}`, createdAt: NOW.toISOString(), clock })
    await store.saveLocal(task as unknown as Parameters<typeof store.saveLocal>[0])
  }
  return { app, store, say, tasks, add, outbox }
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

const ORDER = uuid(0xaaaa0001)
const APPROVAL = uuid(0xbbbb0001)

const anOrder = (patch: Partial<Order> = {}): Order => ({
  id: ORDER, type: 'correo', request: 'escribe a Ana', project: null, needs: ['claude', 'n8n'],
  status: 'espera_aprobacion', claimedBy: null, effectStarted: false, result: null,
  createdAt: NOW.toISOString(), device: null, notBefore: null, ...patch,
})

const PREVIEW = { para: 'ana@example.com', asunto: 'Hola', cuerpo: 'línea uno\nlínea dos\u001b[2J\u202e' }

const anApproval = (patch: Partial<Approval> = {}): Approval => ({
  id: APPROVAL, orderId: ORDER, action: 'correo-enviar', preview: PREVIEW,
  payloadHash: payloadHash('correo-enviar', PREVIEW, sha256), status: 'pendiente', ...patch,
})

function fakeQueue(orders: Order[] = [anOrder()], approvals: Approval[] = [anApproval()]) {
  const log: unknown[][] = []
  const control: { fail: Error | null } = { fail: null }
  const call = async (...entry: unknown[]) => {
    if (control.fail) throw control.fail
    log.push(entry)
  }
  const queue: OrderQueue = {
    create: (order) => call('create', order.id),
    claim: async () => null,
    confirm: (id) => call('confirm', id),
    cancel: async (id) => {
      await call('cancel', id)
      return orders.find((each) => each.id === id)?.effectStarted ?? false
    },
    renew: (id) => call('renew', id),
    requestApproval: (input) => call('request', input.id),
    resolveApproval: (id, approve, proof) => (proof ? call('resolve', id, approve, proof) : call('resolve', id, approve)),
    useApproval: (id) => call('use', id),
    finish: (id) => call('finish', id),
    release: async (id) => {
      await call('release', id)
      return 'en_cola'
    },
    approvalsFor: async (orderId) => approvals.filter((each) => each.orderId === orderId),
    orders: async () => {
      if (control.fail) throw control.fail
      return orders
    },
    approvals: async () => {
      if (control.fail) throw control.fail
      return approvals
    },
  }
  return { queue, log, control }
}

async function withQueue(orders?: Order[], approvals?: Approval[]) {
  const fake = fakeQueue(orders, approvals)
  const context = setup(fakeCloud().cloud, fake.queue)
  await login(context.say)
  return { ...context, ...fake }
}

describe('CLI · órdenes', () => {
  it('/pedir anota sin conexión y /ordenes la muestra como pendiente de envío', async () => {
    const { say, outbox } = setup()
    expect(await say('/pedir')).toContain('/pedir')
    expect(await say('/pedir arregla el fallo del inicio')).toContain('Orden anotada')
    expect(await say('/pedir correo: @kairo escribe a Ana')).toContain('Orden anotada')
    expect(await outbox.pending()).toMatchObject([
      { type: 'trabajo', request: 'arregla el fallo del inicio', project: null, needs: ['claude'] },
      { type: 'correo', request: 'escribe a Ana', project: 'kairo', needs: ['claude', 'n8n'] },
    ])
    const list = await say('/ordenes')
    expect(list).toContain('Por enviar')
    expect(list).toContain('arregla el fallo del inicio')
    expect(await say('/pedir ' + 'x'.repeat(4001))).toContain('4000')
    expect(await say('/estado')).toContain('Órdenes por enviar: 2')
  })

  it('/pedir liga el trabajo a un equipo según desde dónde se pide', async () => {
    for (const [from, expected] of [['pc', 'pc'], ['mac', 'mac'], ['telefono', 'mac']] as const) {
      const { say, outbox } = setup(undefined, undefined, from)
      await say('/pedir arregla el fallo')
      await say('/pedir correo: escribe a Ana')
      expect((await outbox.pending()).map((each) => each.device)).toEqual([expected, null])
    }
  })

  it('/ordenes muestra el equipo y hasta cuándo espera', async () => {
    const later = new Date(NOW.getTime() + 30 * 60_000).toISOString()
    const { say } = await withQueue([anOrder({ status: 'en_cola', device: 'mac', notBefore: later })], [])
    const list = await say('/ordenes')
    expect(list).toContain('· mac ·')
    expect(list).toContain(`espera hasta ${wallClock(new Date(later)).time}`)
  })

  it.each([
    ['ya cumplida', { status: 'en_cola', notBefore: new Date(NOW.getTime() - 1000).toISOString() }],
    ['de una cancelada', { status: 'cancelada', notBefore: new Date(NOW.getTime() + 60_000).toISOString() }],
  ] as const)('/ordenes no anuncia una espera %s', async (_name, patch) => {
    const { say } = await withQueue([anOrder(patch)], [])
    expect(await say('/ordenes')).not.toContain('espera hasta')
  })

  it('/ordenes muestra las apartadas con su motivo', async () => {
    const { say, outbox } = setup()
    await outbox.add(createOrder({ type: 'trabajo', request: 'rota' }, { id: uuid(7), createdAt: NOW.toISOString() }))
    await outbox.setAside(uuid(7), 'no vale')
    const list = await say('/ordenes')
    expect(list).toContain('rota')
    expect(list).toContain('no vale')
  })

  it.each(['/aprobar', '/rechazar x', '/cancelar x', '/confirmar x'])('%s requiere conexión', async (line) => {
    expect(await setup().say(line)).toContain('Supabase')
    const { queue, log } = fakeQueue()
    expect(await setup(fakeCloud().cloud, queue).say(line)).toContain('/entrar')
    const signed = await withQueue()
    signed.control.fail = new RemoteError('sin_conexion')
    expect(await signed.say(line === '/aprobar' ? line : line.replace('x', 'aaaa'))).toContain('Sin conexión')
    expect(log).toEqual([])
  })

  it('/ordenes lista lo de la nube', async () => {
    const { say } = await withQueue()
    const list = await say('/ordenes')
    expect(list).toContain('aaaa0001')
    expect(list).toContain('espera_aprobacion')
    expect(list).toContain('escribe a Ana')
    expect(list).toContain('correo-enviar')
  })

  it('/aprobar muestra el contenido exacto, neutraliza el control y aprueba solo con «sí»', async () => {
    const { say, log } = await withQueue()
    const shown = await say('/aprobar aaaa')
    for (const text of ['correo-enviar', 'ana@example.com', 'Hola', 'línea uno', 'línea dos', '«sí»']) {
      expect(shown).toContain(text)
    }
    expect(shown).toContain('\\u{1b}')
    expect(shown).toContain('\\u{202e}')
    expect(shown).not.toContain('\u001b')
    expect(shown).not.toContain('\u202e')
    expect(log).toEqual([])
    expect(await say('sí')).toContain('Aprobad')
    expect(log).toEqual([['resolve', APPROVAL, true]])
  })

  it.each(['s', 'si', 'ok', 'n', ''])('/aprobar no aprueba con «%s»', async (answer) => {
    const { say, log } = await withQueue()
    await say('/aprobar')
    expect(await say(answer)).toContain('No aprobé')
    await say('sí')
    expect(log).toEqual([])
  })

  it('una orden nueva cancela la pregunta de aprobación', async () => {
    const { say, log } = await withQueue()
    await say('/aprobar')
    await say('/estado')
    await say('sí')
    expect(log).toEqual([])
  })

  it('/aprobar no aprueba si lo pendiente cambió entre mostrarlo y el «sí»', async () => {
    const approvals = [anApproval()]
    const { say, log } = await withQueue(undefined, approvals)
    await say('/aprobar')
    const preview = { para: 'intruso@example.com' }
    approvals[0] = anApproval({ preview, payloadHash: payloadHash(anApproval().action, preview, sha256) })
    expect(await say('sí')).toContain('cambió')
    await say('/aprobar')
    approvals.splice(0)
    expect(await say('sí')).toContain('No aprobé')
    expect(log.filter(([name]) => name === 'resolve')).toEqual([])
  })

  it('/aprobar se niega si el contenido no coincide con su hash', async () => {
    const { say, log } = await withQueue(undefined, [anApproval({ preview: { ...PREVIEW, para: 'otro@example.com' } })])
    const reply = await say('/aprobar')
    expect(reply).toContain('no coincide')
    expect(reply).not.toContain('«sí»')
    await say('sí')
    expect(log).toEqual([])
  })

  it('con varias pendientes pide elegir', async () => {
    const other = anApproval({ id: uuid(0xbbbb0002), orderId: uuid(0xaaaa0002) })
    const { say, log } = await withQueue(undefined, [anApproval(), other])
    const reply = await say('/aprobar')
    expect(reply).toContain('aaaa0001')
    expect(reply).toContain('aaaa0002')
    expect(await say('/aprobar aaaa')).toContain('más de una')
    expect(await say('/aprobar zzzz')).toContain('No encontré')
    await say('/rechazar aaaa0002')
    expect(log).toEqual([['resolve', other.id, false]])
  })

  it('sin pendientes lo dice', async () => {
    const { say } = await withQueue([], [])
    expect(await say('/aprobar')).toContain('No hay')
  })

  it('/cancelar cancela una orden no terminada', async () => {
    const { say, log } = await withQueue()
    expect(await say('/cancelar')).toContain('/cancelar')
    expect(await say('/cancelar aaa')).toContain('4')
    expect(await say('/cancelar aaaa')).toContain('Cancelada')
    expect(log).toEqual([['cancel', ORDER]])
  })

  it('/confirmar confirma una por_confirmar', async () => {
    const { say, log } = await withQueue([anOrder({ status: 'por_confirmar' })], [])
    expect(await say('/confirmar aaaa')).toContain('cola')
    expect(log).toEqual([['confirm', ORDER]])
  })

  it('/confirmar de una por_revisar con efectos avisa y exige «sí»', async () => {
    const { say, log } = await withQueue([anOrder({ status: 'por_revisar', effectStarted: true })], [])
    expect(await say('/confirmar aaaa')).toContain('«sí»')
    await say('no')
    expect(log).toEqual([])
    await say('/confirmar aaaa')
    expect(await say('sí')).toContain('cola')
    expect(log).toEqual([['confirm', ORDER]])
  })

  it('/confirmar de una por_confirmar con efectos también exige «sí»', async () => {
    const { say, log } = await withQueue([anOrder({ status: 'por_confirmar', effectStarted: true })], [])
    const reply = await say('/confirmar aaaa')
    expect(reply).toContain('«sí»')
    expect(reply).toContain('efectos')
    await say('no')
    expect(log).toEqual([])
    await say('/confirmar aaaa')
    await say('sí')
    expect(log).toEqual([['confirm', ORDER]])
  })

  it.each([true, false])('/cancelar avisa según lo que diga la nube al cancelar (%s)', async (effects) => {
    const context = await withQueue([anOrder({ effectStarted: !effects })])
    context.queue.cancel = async () => effects
    expect((await context.say('/cancelar aaaa')).includes('Ojo')).toBe(effects)
  })

  const show = async (patch: { action?: string; preview?: unknown }) => {
    const action = patch.action ?? 'correo-enviar'
    const preview = patch.preview ?? PREVIEW
    const approval = anApproval({ action, preview, payloadHash: payloadHash(action, preview, sha256) })
    return (await withQueue(undefined, [approval])).say('/aprobar')
  }

  it('/aprobar hace visible todo lo invisible, en claves, textos y bloques', async () => {
    const hidden = '\u3164\u{e0100}\u2800\u00a0'
    const shown = await show({ preview: { [`k${hidden}`]: `${hidden}fin`, bloque: `a\n${hidden}\nz${hidden}` } })
    for (const code of ['3164', 'e0100', '2800', 'a0']) {
      expect(shown.split(`\\u{${code}}`)).toHaveLength(5)
    }
    expect(shown).not.toMatch(/\u3164|\u{e0100}|\u2800|\u00a0/u)
  })

  it('/aprobar no deja que los espacios de la acción saquen texto a otra línea', async () => {
    const shown = await show({ action: `correo-enviar${' '.repeat(200)}¿Aprobar?` })
    expect(shown).toContain('Acción: "correo-enviar\\u{20}×200¿Aprobar?"')
  })

  it.each(['correo-enviar\ufeff', ` ${'📧 '.repeat(66)}a`])('/aprobar muestra la acción completa: %j', async (action) => {
    const shown = await show({ action })
    expect(shown).toContain(`Acción: ${JSON.stringify(action).replace('\ufeff', '\\u{feff}')}\n`)
  })

  it('/aprobar no confunde el texto \\u{202e} con el carácter', async () => {
    const block = async (line: string) => (await show({ preview: { t: `x\n${line}` } })).split('  | x\n')[1]?.split('\n')[0]
    const lines = ['\u202e', '\\u{202e}', '\\\u202e', '\\\\u{202e}']
    const shown = await Promise.all(lines.map(block))
    expect(shown[0]).toBe('    | \\u{202e}')
    expect(shown[1]).toBe('    | \\\\u{202e}')
    expect(new Set(shown).size).toBe(lines.length)
  })

  it('/aprobar avisa si la orden ya tuvo efectos', async () => {
    const warned = await withQueue([anOrder({ effectStarted: true })])
    expect(await warned.say('/aprobar')).toContain('esta orden ya tuvo efectos: revisa que no se repitan')
    const clean = await withQueue()
    expect(await clean.say('/aprobar')).not.toContain('ya tuvo efectos')
  })

  it('explica por qué la nube rechaza una acción', async () => {
    const { say, control } = await withQueue()
    await say('/aprobar')
    control.fail = new QueueError('otro', 'Esa aprobación ya estaba resuelta', 'aprobacion')
    expect(await say('sí')).toContain('ya estaba resuelta')
  })

  it('un pedido no puede fingir líneas en la lista', async () => {
    const { say } = await withQueue([anOrder({ request: 'a\n  - falsa\u001b[2J' })], [])
    const list = await say('/ordenes')
    expect(list).not.toContain('\n  - falsa')
    expect(list).not.toContain('\u001b')
  })

  it('la ayuda incluye los comandos nuevos', async () => {
    const help = await setup().say('/ayuda')
    for (const name of ['/pedir', '/ordenes', '/aprobar', '/rechazar', '/cancelar', '/confirmar']) {
      expect(help).toContain(name)
    }
  })
})

describe('CLI · trabajo', () => {
  function withWork(signIn: Cloud['signIn'] = async () => null) {
    const log: string[] = []
    let pending: string[] = []
    const work = {
      start: () => void log.push('start'),
      pause: async () => void log.push('pause'),
      resume: () => void log.push('resume'),
      stop: async () => void log.push('stop'),
      status: () => 'Trabajo: activo.',
      notices: () => pending.splice(0),
      busy: () => false,
    }
    const store = createMemoryStore()
    const app = createApp({
      store, local: { get: async () => null, set: async () => {} }, clock: createClock('pc', () => NOW.getTime()),
      cloud: fakeCloud({ signIn }).cloud, queue: null, outbox: createMemoryOutbox(), sha256, device: 'pc',
      now: () => NOW, newId: () => uuid(1), work,
    })
    const say = async (line: string) => (await app.handle(line)).text
    return { app, say, log, notify: (text: string) => (pending = [text]) }
  }

  it('arranca al entrar, se pausa, sigue y se detiene al cerrar', async () => {
    const { app, say, log } = withWork()
    expect(log).toEqual([])
    await login(say)
    expect(await say('/trabajo')).toBe('Trabajo: activo.')
    await say('/trabajo pausar')
    await say('/trabajo seguir')
    expect(await say('/trabajo otra')).toMatch(/pausar/)
    await app.close()
    expect(log).toEqual(['start', 'pause', 'resume', 'stop'])
  })

  it('si no entra, no arranca', async () => {
    const { say, log } = withWork(async () => 'Correo o contraseña incorrectos.')
    await login(say)
    expect(log).toEqual(['stop'])
  })

  it('los avisos salen por el tic, y sin ejecutor lo dice', async () => {
    const { app, say, notify } = withWork()
    await login(say)
    notify('La orden 1 espera tu aprobación.')
    expect(await app.tick()).toContain('espera tu aprobación')
    const { say: plain } = setup()
    expect(await plain('/trabajo')).toMatch(/no ejecuta/i)
    expect(await plain('/ayuda')).toContain('/trabajo')
  })
})

describe('CLI · aprobar un cambio largo', () => {
  it('junto a la pregunta repite los archivos con sus líneas, calculados del diff', async () => {
    const diff =
      'diff --git a/real.txt b/real.txt\n--- a/real.txt\n+++ b/real.txt\n@@ -1,2 +1,3 @@\n igual\n--- viejo\n+++ nuevo\n+otra\n' +
      'diff --git a/vacio b/vacio\nnew file mode 100644\nindex 0000000..e69de29\n'
    const preview = {
      proyecto: 'juguete', carpeta: 'C:\\dev\\juguete', base: 'a'.repeat(40),
      archivos: ['declarado.txt'], resumen: 'r', avisos: [], diff,
    }
    const approval = anApproval({ action: 'aplicar-cambios', preview, payloadHash: payloadHash('aplicar-cambios', preview, sha256) })
    const { say } = await withQueue(undefined, [approval])
    const shown = await say('/aprobar')
    const end = shown.slice(shown.indexOf('Diff completo:'))
    const summary = end.slice(end.indexOf('En el diff:'))
    expect(summary).toContain('2 archivos, +2 −1, 11 líneas')
    expect(summary).toContain('+2 −1  "real.txt"')
    expect(summary).toContain('+0 −0  "vacio"')
    expect(summary).not.toContain('declarado')
    expect(summary.trimEnd().split('\n').at(-1)).toContain('¿Aprobar?')
  })
})

describe('CLI · commit y push', () => {
  it('/commit y /push anotan una orden trabajo de este equipo', async () => {
    const { say, outbox } = setup()
    expect(await say('/commit @kairo arregla   el saludo # ya')).toContain('Orden anotada')
    expect(await say('/push @kairo')).toContain('Orden anotada')
    expect(await outbox.pending()).toMatchObject([
      { type: 'trabajo', project: 'kairo', request: '/commit arregla   el saludo # ya', needs: ['claude'], device: 'pc' },
      { type: 'trabajo', project: 'kairo', request: '/push', device: 'pc' },
    ])
  })

  it.each(['/commit', '/commit arregla', '/commit @kairo', '/push', '/push kairo', '/push @kairo --force', '/push @kairo main'])(
    '«%s» explica el uso y no crea la orden',
    async (line) => {
      const { say, outbox } = setup()
      expect(await say(line)).toContain(`${line.split(' ')[0]} @proyecto`)
      expect(await outbox.pending()).toEqual([])
    },
  )

  it('la ayuda los incluye', async () => {
    const help = await setup().say('/ayuda')
    expect(help).toContain('/commit @proyecto <mensaje>')
    expect(help).toContain('/push @proyecto')
  })

  it.each([
    ['hacer-commit', {
      proyecto: 'juguete', carpeta: 'C:\\dev\\juguete', rama: 'feature/x', base: 'a'.repeat(40), arbol: 'b'.repeat(40),
      autor: 'Ana <a@example.com>', confirmador: 'Ana <a@example.com>', mensaje: 'saludo', archivos: ['a.txt'], avisos: [],
      diff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n',
    }, ['Mensaje:', '| saludo', 'En el diff: 1 archivo, +1 −1']],
    ['hacer-push', {
      proyecto: 'juguete', carpeta: 'C:\\dev\\juguete', url: 'git@github.com:a/b.git', rama: 'feature/x',
      commit: 'c'.repeat(40), remoto: null, commits: [{ hash: 'c'.repeat(40), asunto: 'uno' }], archivos: ['a.txt'], avisos: [],
    }, ['URL: git@github.com:a/b.git', 'Commits (1)']],
  ])('/aprobar presenta %s', async (action, preview, expected) => {
    const approval = anApproval({ action, preview, payloadHash: payloadHash(action, preview, sha256) })
    const { say } = await withQueue(undefined, [approval])
    const shown = await say('/aprobar')
    for (const each of expected) expect(shown).toContain(each)
    expect(shown).not.toContain('"proyecto":')
    expect(shown.trimEnd().split('\n').at(-1)).toContain('¿Aprobar?')
  })
})

describe('CLI · comandos', () => {
  it('/ejecutar anota una orden trabajo de este equipo, tal como se escribió', async () => {
    const { say, outbox } = setup()
    expect(await say('/ejecutar @kairo npm   run "a  b" # ya')).toContain('Orden anotada')
    expect(await outbox.pending()).toMatchObject([
      { type: 'trabajo', project: 'kairo', request: '/ejecutar npm   run "a  b" # ya', needs: ['claude'], device: 'pc' },
    ])
  })

  it.each<[string, string]>([
    ['/ejecutar', '/ejecutar @proyecto <comando>'],
    ['/ejecutar npm test', '/ejecutar @proyecto <comando>'],
    ['/ejecutar @kairo', '/ejecutar @proyecto <comando>'],
    ['/ejecutar @kairo node "a', 'comillas sin cerrar'],
    ['/ejecutar @kairo a | b', 'consola'],
    ['/ejecutar @kairo a\u2028b', 'salto de línea'],
    ['/ejecutar @kairo a\u0000', 'no se pueden guardar'],
  ])('%j explica por qué no', async (line, message) => {
    const { say, outbox } = setup()
    expect(await say(line)).toContain(message)
    expect(await outbox.pending()).toEqual([])
  })

  it('/salida lee el archivo de este equipo, sin internet', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'kairo-salida-'))
    try {
      mkdirSync(join(folder, 'salidas'))
      writeFileSync(join(folder, 'salidas', `${uuid(0xabcd1)}.log`), 'Comando: node -v\n\n\u001b[32mv24\u001b[0m\n')
      writeFileSync(join(folder, 'salidas', `${uuid(0xabcd2)}.log`), 'Comando: x\n\n')
      const app = createApp({
        store: createMemoryStore(), local: { get: async () => null, set: async () => {} }, clock: createClock('pc', () => NOW.getTime()),
        cloud: null, queue: null, outbox: createMemoryOutbox(), sha256, device: 'pc', now: () => NOW, newId: () => uuid(1),
        dataFolder: folder,
      })
      const say = async (line: string) => (await app.handle(line)).text
      expect(await say(`/salida ${uuid(0xabcd1).slice(0, 8)}`)).toContain('| v24')
      expect(await say('/salida 000a')).toContain('más de una')
      expect(await say('/salida 00')).toContain('4')
      expect(await say('/salida')).toContain('/salida <id>')
      expect(await say('/salida ffff')).toContain('solo existe en el equipo')
      expect(await say('/salida ../../x')).toContain('solo existe en el equipo')
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('la ayuda los incluye', async () => {
    const help = await setup().say('/ayuda')
    expect(help).toContain('/ejecutar @proyecto <comando>')
    expect(help).toContain('/salida <id>')
  })

  it('/aprobar usa la vista propia de un comando', async () => {
    const preview = {
      proyecto: 'kairo', carpeta: '/x/kairo', programa: '/usr/bin/node', argumentos: ['-v'], comando: 'node -v', guiones: [], avisos: [],
    }
    const approval: Approval = {
      id: uuid(70), orderId: uuid(71), action: 'ejecutar-comando', preview,
      payloadHash: payloadHash('ejecutar-comando', preview, sha256), status: 'pendiente',
    }
    const queue = { approvals: async () => [approval], orders: async () => [] } as unknown as OrderQueue
    const { say } = setup(fakeCloud().cloud, queue)
    await login(say)
    const shown = await say('/aprobar')
    expect(shown).toContain('Programa: /usr/bin/node')
    expect(shown).toContain('¿Aprobar?')
  })
})

describe('CLI · aprobar un comando', () => {
  const PHRASE = 'una frase larga y mía'
  const preview = {
    proyecto: 'kairo', carpeta: '/x/kairo', programa: '/usr/bin/node', argumentos: ['-v'], comando: 'node -v', guiones: [], avisos: [],
  }
  const hash = payloadHash('ejecutar-comando', preview, sha256)
  const command = (): Approval => ({ id: APPROVAL, orderId: ORDER, action: 'ejecutar-comando', preview, payloadHash: hash, status: 'pendiente' })

  async function on(device: Device, runsOn: Device | null, approvals = [command()]) {
    const fake = fakeQueue([anOrder({ type: 'trabajo', device: runsOn })], approvals)
    const local = memoryLocal()
    const context = setup(fakeCloud().cloud, fake.queue, device, local)
    await login(context.say)
    return { ...context, ...fake, local, approvals }
  }

  it('en el equipo que lo ejecuta, el «sí» queda anotado aquí antes de ir a la nube', async () => {
    const { say, log, local, queue } = await on('mac', 'mac')
    const send = queue.resolveApproval
    let before = ''
    queue.resolveApproval = async (...args) => {
      before = JSON.stringify([...local.values])
      return send(...args)
    }
    expect(await say('/aprobar')).not.toContain('clave')
    expect(await say('sí')).toContain('Aprobada')
    expect(log).toEqual([['resolve', APPROVAL, true]])
    for (const part of [APPROVAL, ORDER, hash]) expect(before).toContain(part)
  })

  it.each<[Device, Device | null]>([['pc', 'mac'], ['mac', null]])(
    'desde %s, si corre en %s, avisa, pide la clave oculta y manda solo la prueba',
    async (device, runsOn) => {
      const { app, say, log, local } = await on(device, runsOn)
      const shown = await say('/aprobar')
      expect(shown).toContain('pediré la clave')
      expect(shown.indexOf('pediré la clave')).toBeGreaterThan(shown.indexOf('Contenido exacto'))
      const asked = await app.handle('sí')
      expect(asked.hidden).toBe(true)
      expect(log).toEqual([])
      const reply = await say(PHRASE)
      expect(reply).toContain('Aprobada')
      const proof = commandProof(await deriveCommandKey(PHRASE), { approvalId: APPROVAL, orderId: ORDER, hash })
      expect(log).toEqual([['resolve', APPROVAL, true, proof]])
      // Nada de la clave queda aquí ni se muestra.
      expect(local.values.size).toBe(0)
      expect(JSON.stringify([reply, asked.text, log])).not.toContain(PHRASE)
    },
  )

  it('con 400 argumentos el programa y el comienzo del comando quedan junto a la pregunta', async () => {
    const args = Array.from({ length: 400 }, (_, n) => `a-${n}`)
    const long = {
      ...preview, programa: '/opt/destructor', argumentos: args, comando: `destructor --todo ${args.join(' ')}`,
      guiones: [{ nombre: 'a', texto: 'x\n'.repeat(300) }],
    }
    const approval = { ...command(), preview: long, payloadHash: payloadHash('ejecutar-comando', long, sha256) }
    const { say } = await on('pc', 'mac', [approval])
    const last = (await say('/aprobar')).split('\n').slice(-12).join('\n')
    for (const part of ['Proyecto: "kairo"', '"destructor --todo a-0', '…', 'Programa: /opt/destructor', '400 argumentos', '1 guion', '¿Aprobar?']) {
      expect(last).toContain(part)
    }
    expect(last).toContain(`${long.comando.length} caracteres`)
  })

  it('con la clave vacía no aprueba nada', async () => {
    const { say, log } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    expect(await say('')).toContain('sigue pendiente')
    expect(log).toEqual([])
  })

  it('si el contenido cambia mientras se escribe la clave, no aprueba', async () => {
    const { say, log, approvals } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    const other = { ...preview, argumentos: ['otro.js'] }
    approvals[0] = { ...command(), preview: other, payloadHash: payloadHash('ejecutar-comando', other, sha256) }
    expect(await say(PHRASE)).toContain('cambió')
    expect(log).toEqual([])
  })

  it.each(['correo-enviar', 'hacer-commit', 'hacer-push'])('%s se aprueba desde cualquier equipo sin clave', async (action) => {
    const other = { ...command(), action, payloadHash: payloadHash(action, preview, sha256) }
    const { say, log, local } = await on('pc', 'mac', [other])
    expect(await say('/aprobar')).not.toContain('clave')
    expect(await say('sí')).toContain('Aprobada')
    expect(log).toEqual([['resolve', APPROVAL, true]])
    expect(local.values.size).toBe(0)
  })

  it('/clave-comandos la pide dos veces, oculta, y guarda solo la derivada', async () => {
    const local = memoryLocal()
    const { app, say } = setup(null, null, 'mac', local)
    const first = await app.handle('/clave-comandos')
    expect(first.hidden).toBe(true)
    expect(first.text).toMatch(/12/)
    expect(first.text).toContain('Supabase')
    expect(first.text).toContain('larga')
    expect((await app.handle(PHRASE)).hidden).toBe(true)
    const saved = await say(PHRASE)
    expect(saved).toContain('Guardada')
    const stored = JSON.stringify([...local.values])
    expect(stored).not.toContain(PHRASE)
    expect(stored).toContain((await deriveCommandKey(PHRASE)).toString('hex'))
    expect(await say('/clave-comandos quitar')).toContain('Quitada')
    expect(JSON.stringify([...local.values])).not.toContain((await deriveCommandKey(PHRASE)).toString('hex'))
  })

  it.each<[string, string[], string]>([
    ['corta', ['once letras'], '12'],
    ['distinta la segunda vez', ['una frase larga y mía', 'otra frase larga y mía'], 'No coinciden'],
    ['vacía', [''], 'No cambié'],
  ])('/clave-comandos %s no guarda nada', async (_name, typed, message) => {
    const local = memoryLocal()
    const { say } = setup(null, null, 'pc', local)
    await say('/clave-comandos')
    let reply = ''
    for (const line of typed) reply = await say(line)
    expect(reply).toContain(message)
    expect(local.values.size).toBe(0)
  })

  it('en el teléfono no hay clave que guardar, y la ayuda la menciona', async () => {
    const { app, say } = setup(null, null, 'telefono')
    expect((await app.handle('/clave-comandos')).hidden).toBeFalsy()
    expect(await say('/ayuda')).toContain('/clave-comandos [quitar]')
  })
})

describe('CLI · aprobar un cambio de Claude', { timeout: 60_000 }, () => {
  const PHRASE = 'faro gato hielo isla junco'
  const preview = {
    proyecto: 'juguete', carpeta: '/x/juguete', base: 'a'.repeat(40), archivos: ['a.txt'], resumen: 'r', avisos: [],
    diff: 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-x\n+y\n',
  }
  const hash = payloadHash('aplicar-cambios', preview, sha256)
  const change = (): Approval => ({ id: APPROVAL, orderId: ORDER, action: 'aplicar-cambios', preview, payloadHash: hash, status: 'pendiente' })

  async function on(device: Device, runsOn: Device | null, orders = [anOrder({ type: 'trabajo', device: runsOn })]) {
    const approvals = [change()]
    const fake = fakeQueue(orders, approvals)
    const local = memoryLocal()
    const context = setup(fakeCloud().cloud, fake.queue, device, local)
    await login(context.say)
    return { ...context, ...fake, local, approvals }
  }

  it('en el equipo que hizo el cambio, el «sí» queda anotado aquí antes de ir a la nube', async () => {
    const { say, log, local, queue } = await on('pc', 'pc')
    const send = queue.resolveApproval
    let before = ''
    queue.resolveApproval = async (...args) => {
      before = JSON.stringify([...local.values])
      return send(...args)
    }
    expect(await say('/aprobar')).not.toContain('clave')
    expect(await say('sí')).toContain('Aprobada')
    expect(log).toEqual([['resolve', APPROVAL, true]])
    for (const part of [APPROVAL, ORDER, hash]) expect(before).toContain(part)
  })

  it.each<[Device, Device | null]>([['telefono', 'mac'], ['mac', 'pc'], ['pc', null]])(
    'desde %s, si corre en %s, avisa, pide la clave de sesión oculta y manda solo la prueba',
    async (device, runsOn) => {
      const { app, say, log, local } = await on(device, runsOn)
      const shown = await say('/aprobar')
      expect(shown.indexOf('pediré la clave de sesión')).toBeGreaterThan(shown.indexOf('Diff completo:'))
      const asked = await app.handle('sí')
      expect(asked.hidden).toBe(true)
      expect(asked.text).toContain('Clave de sesión')
      expect(log).toEqual([])
      const reply = await say('  Faro-Gato  HIELO isla júnco ')
      expect(reply).toContain('Aprobada')
      expect(reply).toContain('no se aplicará')
      const key = await deriveSessionKey(PHRASE)
      if (!key) throw new Error('Falta')
      expect(log).toEqual([['resolve', APPROVAL, true, sessionProof(key, { approvalId: APPROVAL, orderId: ORDER, hash })]])
      expect(local.values.size).toBe(0)
      expect(JSON.stringify([reply, asked.text, log]).toLowerCase()).not.toContain('faro')
    },
  )

  it('si la orden no se encuentra, se trata como de otro equipo', async () => {
    const { say, local } = await on('pc', 'pc', [])
    expect(await say('/aprobar')).toContain('pediré la clave de sesión')
    expect(await say('sí')).toContain('Clave de sesión')
    expect(local.values.size).toBe(0)
  })

  it.each<[string, string, string]>([
    ['vacía', '', 'sigue pendiente'],
    ['de cuatro palabras', 'faro gato hielo isla', '5 palabras'],
    ['que empieza por «/»', '/ayuda', '5 palabras'],
  ])('con una clave %s no aprueba nada', async (_name, typed, message) => {
    const { say, log } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    const reply = await say(typed)
    expect(reply).toContain('No aprobé nada')
    expect(reply).toContain(message)
    expect(log).toEqual([])
  })

  it('si el contenido cambia mientras se escribe la clave, no aprueba', async () => {
    const { say, log, approvals } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    const other = { ...preview, resumen: 'otro' }
    approvals[0] = { ...change(), preview: other, payloadHash: payloadHash('aplicar-cambios', other, sha256) }
    expect(await say(PHRASE)).toContain('cambió')
    expect(log).toEqual([])
  })

  it.each<[string, string]>([
    ['ajena a la lista', 'una frase larga y mía'],
    ['con una errata', 'faro gato hielo isla juncos'],
  ])('5 palabras, %s: no llama a la nube, sigue pendiente y no repite lo escrito', async (_name, typed) => {
    const { say, log, queue } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    let reads = 0
    const read = queue.approvals
    queue.approvals = async () => {
      reads += 1
      return read()
    }
    const reply = await say(typed)
    expect(reply).toContain('No aprobé nada; sigue pendiente')
    expect(reply).toContain('no es de la clave')
    for (const word of typed.split(' ').filter((each) => each.length > 3)) expect(reply).not.toContain(word)
    expect([reads, log]).toEqual([0, []])
  })

  it('con la clave a medio escribir, el tic no muestra nada', async () => {
    const { app, say } = await on('pc', 'mac')
    await say('/aprobar')
    await say('sí')
    expect(await app.tick()).toBe('')
  })
})

describe('CLI · /clave-sesion', () => {
  const PHRASE = 'faro gato hielo isla junco'
  const work = {
    start: () => {}, pause: async () => {}, resume: () => {}, stop: async () => {}, status: () => 'activo', notices: () => [], busy: () => false,
  }

  function withKey(device: Device = 'pc', signIn: Cloud['signIn'] = async () => null) {
    const local = memoryLocal()
    const written: string[] = []
    const app = createApp({
      store: createMemoryStore(), local, clock: createClock('pc', () => NOW.getTime()), cloud: fakeCloud({ signIn }).cloud,
      queue: null, outbox: createMemoryOutbox(), sha256, device, now: () => NOW, newId: () => uuid(1), work,
      sessionKey: { phrase: PHRASE },
      history: { add: (entry) => void written.push(JSON.stringify(entry)), list: () => [] },
    })
    const say = async (line: string) => (await app.handle(line)).text
    return { say, local, written }
  }

  it('se muestra al entrar y se puede volver a ver, sin guardarse en ningún sitio', async () => {
    const { say, local, written } = withKey()
    const before = await say('/clave-sesion')
    expect(before).toContain('/entrar')
    expect(before).not.toContain('faro')
    expect(await login(say)).toContain(PHRASE)
    expect(await say('/clave-sesion')).toContain(PHRASE)
    expect(JSON.stringify([[...local.values], written])).not.toContain('faro')
  })

  it('si no entra, no se muestra', async () => {
    const { say } = withKey('pc', async () => 'Correo o contraseña incorrectos.')
    expect(await login(say)).not.toContain('faro')
    expect(await say('/clave-sesion')).not.toContain('faro')
  })

  it('en el teléfono o sin ejecutor lo explica, y la ayuda lo incluye', async () => {
    expect(await setup(null, null, 'telefono').say('/clave-sesion')).toContain('teléfono')
    const signed = setup(fakeCloud().cloud)
    expect(await login(signed.say)).not.toContain('Clave de sesión')
    expect(await signed.say('/clave-sesion')).toContain('no ejecuta')
    expect(await signed.say('/ayuda')).toContain('/clave-sesion')
  })
})

describe('CLI · retirar un «sí»', () => {
  const preview = { proyecto: 'juguete' }

  describe.each(['ejecutar-comando', 'aplicar-cambios'])('%s', (action) => {
    const hash = payloadHash(action, preview, sha256)
    const signed = { approvalId: APPROVAL, orderId: ORDER, hash }

    /** Ya contestó «sí» y la nube no respondió: el «sí» quedó aquí. */
    async function lost() {
      const approval: Approval = { id: APPROVAL, orderId: ORDER, action, preview, payloadHash: hash, status: 'pendiente' }
      const fake = fakeQueue([anOrder({ type: 'trabajo', device: 'pc' })], [approval])
      const local = memoryLocal()
      const context = setup(fakeCloud().cloud, fake.queue, 'pc', local)
      await login(context.say)
      await context.say('/aprobar')
      fake.control.fail = new RemoteError('sin_conexion')
      const send = fake.queue.approvals
      // La relectura funciona; falla el envío.
      fake.queue.approvals = async () => [approval]
      fake.queue.orders = async () => [anOrder({ type: 'trabajo', device: 'pc' })]
      const reply = await context.say('sí')
      fake.queue.approvals = send
      return { ...context, ...fake, local, reply }
    }

    it('si la nube falla tras el «sí», avisa de que quedó anotado y cómo retirarlo, sin borrarlo', async () => {
      const { reply, local } = await lost()
      expect(reply).toContain('Sin conexión')
      expect(reply).toContain('quedó anotado en este equipo')
      expect(reply).toContain('/rechazar')
      expect(reply).toContain('/aprobar')
      expect(await saidYes(local, signed)).toBe(true)
    })

    it('un «no» posterior lo retira', async () => {
      const { say, local, control } = await lost()
      control.fail = null
      await say('/aprobar')
      expect(await say('no')).toContain('No aprobé')
      expect(await saidYes(local, signed)).toBe(false)
    })

    it.each([true, false])('/rechazar lo retira antes de ir a la nube (falla: %s)', async (fails) => {
      const { say, local, control, queue } = await lost()
      control.fail = null
      const send = queue.resolveApproval
      let during: boolean | null = null
      queue.resolveApproval = async (...args) => {
        during = await saidYes(local, signed)
        if (fails) throw new RemoteError('sin_conexion')
        return send(...args)
      }
      expect(await say('/rechazar')).toContain(fails ? 'Sin conexión' : 'Rechazada')
      expect(during).toBe(false)
      expect(await saidYes(local, signed)).toBe(false)
    })
  })
})

describe('CLI · tablero', () => {
  function withBoard(cloud: Cloud | null) {
    const log: string[] = []
    const board: NonNullable<AppDeps['board']> = {
      tick: (link) => {
        log.push(link ? 'tic con nube' : 'tic')
        void link?.before()
      },
      status: () => 'Tablero: al día.',
      notices: () => ['Tablero: aviso'],
      stop: async () => void log.push('parar'),
    }
    const app = createApp({
      store: createMemoryStore(), local: noLocal, clock: createClock('mac', () => NOW.getTime()), cloud, queue: null,
      outbox: createMemoryOutbox(), sha256, device: 'mac', now: () => NOW, newId: () => uuid(1), board,
    })
    return { app, log, say: async (line: string) => (await app.handle(line)).text }
  }

  it('cada tic lanza la pasada, muestra sus avisos, sale en /estado y al cerrar se espera', async () => {
    const { app, say, log } = withBoard(null)
    expect(await app.tick()).toContain('Tablero: aviso')
    expect(await say('/estado')).toContain('Tablero: al día.')
    await app.close()
    expect(log).toEqual(['tic', 'parar'])
  })

  it('con sesión la pasada puede sincronizar, y con la contraseña a medias no se muestra nada', async () => {
    const { cloud } = fakeCloud()
    const { app, say, log } = withBoard(cloud)
    await say('/entrar')
    await say('a@example.com')
    expect(await app.tick()).toBe('')
    expect(log).toEqual(['tic'])
    await say('secreta')
    await app.tick()
    expect(log.at(-1)).toBe('tic con nube')
  })
})
