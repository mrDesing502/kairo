import { wasRequestedHere } from '@kairo/agent'
import {
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  payloadHash,
  RemoteError,
  type Approval,
  type Device,
  type Order,
  type OrderQueue,
} from '@kairo/core'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createApp, type AppDeps, type Cloud } from './app.js'
import { commitMessage } from './flow.js'
import type { WorkEvent } from './work.js'

const NOW = new Date('2026-12-28T05:30:00.000Z')
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const uuid = (n: number) => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`

let base: string
let project: string

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-flujo-')))
  project = join(base, 'proyectos', 'Mi Tienda')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }))
})
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

/** La nube, la bandeja, lo local y el ejecutor: lo que sobrevive a cerrar Kairo. */
function world() {
  const values = new Map<string, string>([['carpetas', JSON.stringify([join(base, 'proyectos')])]])
  const local = { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }
  const outbox = createMemoryOutbox()
  const store = createMemoryStore()
  const orders: Order[] = []
  const approvals: Approval[] = []
  const events: WorkEvent[] = []
  const net = { offline: false, reads: 0, ids: 0 }
  const reach = () => {
    if (net.offline) throw new RemoteError('sin_conexion')
  }
  const byId = (id: string) => {
    const found = orders.find((each) => each.id === id)
    if (!found) throw new Error('No hay orden')
    return found
  }
  const queue: OrderQueue = {
    async create() {},
    claim: async () => null,
    async confirm(id) {
      reach()
      byId(id).status = 'en_cola'
    },
    async cancel(id) {
      reach()
      byId(id).status = 'cancelada'
      return byId(id).effectStarted
    },
    renew: async () => {},
    requestApproval: async () => {},
    async resolveApproval(id, approve) {
      reach()
      const found = approvals.find((each) => each.id === id)
      if (!found) throw new Error('No hay aprobación')
      found.status = approve ? 'aprobada' : 'rechazada'
      byId(found.orderId).status = approve ? 'en_cola' : 'cancelada'
    },
    useApproval: async () => {},
    finish: async () => {},
    release: async () => 'en_cola',
    async orders() {
      reach()
      net.reads += 1
      return structuredClone(orders)
    },
    async approvals() {
      reach()
      return structuredClone(approvals.filter((each) => each.status === 'pendiente'))
    },
    async approvalsFor(orderId) {
      reach()
      return structuredClone(approvals.filter((each) => each.orderId === orderId))
    },
  }
  const cloud: Cloud = {
    signIn: async () => null,
    async syncNow() {
      if (net.offline) return 'sin_conexion'
      for (const order of await outbox.pending()) {
        orders.push({ ...order, status: 'en_cola', claimedBy: null, effectStarted: false, result: null, notBefore: null })
        await outbox.remove(order.id)
      }
      return 'al_dia'
    },
    state: () => (net.offline ? 'sin_conexion' : 'al_dia'),
  }

  /** La última orden anotada, esté ya en la nube o todavía en la bandeja. */
  const last = async () => (await outbox.pending()).at(-1) ?? orders.at(-1)
  const emit = (outcome: WorkEvent['outcome']) => events.push({ orderId: orders.at(-1)?.id ?? '', outcome })

  /** El ejecutor pide permiso para la última orden. */
  function asks(action: string) {
    const order = orders.at(-1)
    if (!order) throw new Error('No hay orden')
    const preview = { proyecto: 'Mi Tienda', marca: `${action} ${order.id}` }
    net.ids += 1
    approvals.push({
      id: uuid(0xbbbb0000 + net.ids), orderId: order.id, action, preview,
      payloadHash: payloadHash(action, preview, sha256), status: 'pendiente',
    })
    order.status = 'espera_aprobacion'
    emit('aprobacion')
  }

  /** La última orden termina; lo aprobado queda usado. */
  function ends(status: 'hecha' | 'fallida' | 'por_revisar', result = 'Listo.') {
    const order = orders.at(-1)
    if (!order) throw new Error('No hay orden')
    for (const each of approvals) if (each.orderId === order.id && each.status === 'aprobada') each.status = 'usada'
    order.status = status
    order.result = result
    emit(status)
  }

  return { values, local, outbox, store, orders, approvals, events, net, queue, cloud, asks, ends, last }
}

type World = ReturnType<typeof world>
type Options = { device?: Device; patch?: Partial<AppDeps>; login?: boolean }

async function open(state: World, { device = 'pc', patch = {}, login = true }: Options = {}) {
  const work = {
    start: () => {}, pause: async () => {}, resume: () => {}, stop: async () => {}, status: () => 'activo', busy: () => false,
    notices: (claim?: (event: WorkEvent) => boolean) =>
      state.events.splice(0).flatMap((event) => (claim?.(event) ? [] : [`La orden ${event.orderId.slice(0, 8)}: ${event.outcome}`])),
  }
  const app = createApp({
    store: state.store, local: state.local, clock: createClock('pc', () => NOW.getTime()), cloud: state.cloud, queue: state.queue,
    outbox: state.outbox, sha256, device, now: () => NOW, newId: () => uuid((state.net.ids += 1)), work,
    dataFolder: join(base, 'datos'), ...patch,
  })
  const say = async (line: string) => (await app.handle(line)).text
  if (login) {
    await say('/entrar')
    await say('a@example.com')
    await say('secreta')
  }
  return { app, say, tick: () => app.tick() }
}

const START = 'en mi tienda, Cambia el TÍTULO del menú'
const flow = (state: World) => JSON.parse(state.values.get('flujo') || 'null') as Record<string, unknown> | null

/** Deja el trabajo con los cambios aplicados y la pregunta de las pruebas hecha. */
async function applied(state: World, kairo: Awaited<ReturnType<typeof open>>) {
  await kairo.say(START)
  await kairo.tick()
  state.asks('aplicar-cambios')
  await kairo.tick()
  await kairo.say('sí')
  state.ends('hecha', 'Cambié 1 archivo.')
  return kairo.tick()
}

/** De la pregunta del paso hasta que su orden termina. */
async function approve(state: World, kairo: Awaited<ReturnType<typeof open>>, answer: string, action: string, result = 'Listo.') {
  await kairo.say(answer)
  await kairo.tick()
  state.asks(action)
  const shown = await kairo.tick()
  await kairo.say('sí')
  state.ends('hecha', result)
  return { shown, next: await kairo.tick() }
}

describe('flujo de trabajo', () => {
  it('va de la frase al push, y cada paso espera su «sí»', async () => {
    const state = world()
    const kairo = await open(state)
    expect(await kairo.say(START)).toContain('Orden anotada')
    const order = await state.last()
    expect(order).toMatchObject({ type: 'trabajo', project: 'mi tienda', request: 'Cambia el TÍTULO del menú', device: 'pc' })
    expect(await wasRequestedHere(state.local, order as Order, sha256)).toBe(true)
    await kairo.tick()

    state.asks('aplicar-cambios')
    const shown = await kairo.tick()
    expect(shown).toContain('Contenido exacto:')
    expect(shown).toContain('¿Aprobar? Escribe «sí»')
    expect(shown).not.toContain('espera tu aprobación: /aprobar')
    expect(await kairo.tick()).toBe('')
    expect(await kairo.say('sí')).toContain('Aprobada')
    state.ends('hecha', 'Cambié 1 archivo.')
    const tests = await kairo.tick()
    expect(tests).toContain('¿Corro `npm test`?')
    expect(tests).toContain('corre <comando>')
    expect(await kairo.tick()).toBe('')

    const ran = await approve(state, kairo, 'sí', 'ejecutar-comando', 'El comando terminó bien.')
    expect(state.orders[1]?.request).toBe('/ejecutar npm test')
    expect(ran.next).toContain('¿Hago el commit con el mensaje «Cambia el TÍTULO del menú»?')

    const committed = await approve(state, kairo, 'sí', 'hacer-commit')
    expect(state.orders[2]?.request).toBe('/commit Cambia el TÍTULO del menú')
    expect(committed.next).toContain('¿Subo la rama?')

    const pushed = await approve(state, kairo, 'sí', 'hacer-push', 'Subí abc a origin.')
    expect(state.orders[3]?.request).toBe('/push')
    expect(state.orders[3]?.project).toBe('mi tienda')
    expect(pushed.next).toContain('Trabajo terminado.')
    expect(flow(state)).toBeNull()
  })

  it('otro comando, otro mensaje, y «no» cierra sin subir', async () => {
    const state = world()
    const kairo = await open(state)
    await applied(state, kairo)
    expect(await kairo.say('corre npm test | cat')).toContain('No hay consola')
    await approve(state, kairo, 'corre npm run build', 'ejecutar-comando')
    expect(state.orders[1]?.request).toBe('/ejecutar npm run build')
    await kairo.say('sigue con el trabajo')
    expect(await kairo.say('mensaje: fix: título')).toContain('«fix: título»')
    await approve(state, kairo, 'sí', 'hacer-commit')
    expect(state.orders[2]?.request).toBe('/commit fix: título')
    expect(await kairo.say('no')).toContain('sin subir')
    expect(flow(state)).toBeNull()
    expect(state.orders).toHaveLength(3)
  })

  it('sin guion de pruebas pide el comando o «no»', async () => {
    writeFileSync(join(project, 'package.json'), '{}')
    const state = world()
    const kairo = await open(state)
    expect(await applied(state, kairo)).toContain('No encontré un guion «test»')
    expect(await kairo.say('sí')).toContain('corre <comando>')
    expect(await kairo.say('no')).toContain('¿Hago el commit')
    expect(await kairo.say('no')).toContain('sin commit')
    expect(state.orders).toHaveLength(1)
  })

  it('en mitad de una aprobación, otra línea se atiende y no aprueba ni descarta', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    await kairo.tick()
    expect(await kairo.say('anota comprar café')).toContain('comprar café')
    expect(state.approvals[0]?.status).toBe('pendiente')
    await kairo.say('no')
    expect(await kairo.say('sí')).not.toContain('Aprobada')
    expect(state.approvals[0]?.status).toBe('pendiente')
    expect(await kairo.tick()).toBe('')
    expect(await kairo.say('sigue con el trabajo')).toContain('¿Aprobar?')
    expect(await kairo.say('si')).toContain('No aprobé')
    expect(state.approvals[0]?.status).toBe('pendiente')
  })

  it('«/aprobar» a mano se sigue tragando la línea', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    await kairo.say('/aprobar')
    expect(await kairo.say('anota comprar café')).toContain('No aprobé nada')
  })

  it('su pregunta no sustituye a otra, y ese «sí» no toca el flujo', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    expect(await kairo.say('el perro azul')).toContain('(s/n)')
    expect(await kairo.tick()).toBe('')
    expect(await kairo.say('sí')).toContain('Anotado')
    expect(state.approvals[0]?.status).toBe('pendiente')
    // Queda la pregunta de la duración: todavía no es su turno.
    expect(await kairo.tick()).toBe('')
    await kairo.say('')
    expect(await kairo.tick()).toContain('¿Aprobar?')
  })

  it('no aparece con una clave a medio escribir', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    await kairo.say('/entrar')
    await kairo.say('a@example.com')
    expect(await kairo.tick()).toBe('')
    await kairo.say('secreta')
    expect(await kairo.tick()).toContain('¿Aprobar?')
  })

  it('si fallan las pruebas se detiene; «sigue» ofrece el commit avisando', async () => {
    const state = world()
    const kairo = await open(state)
    await applied(state, kairo)
    await kairo.say('sí')
    await kairo.tick()
    state.asks('ejecutar-comando')
    await kairo.tick()
    await kairo.say('sí')
    state.ends('fallida', 'El comando terminó mal.')
    const stopped = await kairo.tick()
    expect(stopped).toContain('Las pruebas fallaron')
    expect(stopped).toContain('El comando terminó mal.')
    expect(stopped).toContain(`/salida ${state.orders[1]?.id.slice(0, 8)}`)
    expect(stopped).not.toContain('¿Hago el commit')
    expect(await kairo.tick()).toBe('')
    expect(await kairo.say('sigue con el trabajo')).toContain('Ojo: las pruebas fallaron.\n¿Hago el commit')
    expect(state.orders).toHaveLength(2)
  })

  it('tras un fallo de commit, «sigue» lo vuelve a ofrecer sin ejecutarlo', async () => {
    const state = world()
    const kairo = await open(state)
    await applied(state, kairo)
    await kairo.say('no')
    await kairo.say('sí')
    await kairo.tick()
    state.ends('fallida', 'No hago commit ni push en «main».')
    expect(await kairo.tick()).toContain('en «main»')
    expect(await kairo.say('sigue con el trabajo')).toContain('¿Hago el commit')
    expect(state.orders).toHaveLength(2)
  })

  it('una orden rechazada detiene el flujo', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    await kairo.tick()
    await kairo.say('/rechazar')
    expect(await kairo.tick()).toContain('se canceló o se rechazó')
    expect(await kairo.say('sigue con el trabajo')).toContain('¿Vuelvo a pedir el cambio')
    await kairo.say('sí')
    await kairo.tick()
    expect(state.orders).toHaveLength(2)
  })

  it('por revisar no repite: remite a /confirmar o a dejarlo', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.ends('por_revisar', 'Se cortó.')
    expect(await kairo.tick()).toContain('/confirmar')
    const again = await kairo.say('sigue con el trabajo')
    expect(again).toContain('No la repito')
    expect(state.orders).toHaveLength(1)
    await kairo.say(`/confirmar ${state.orders[0]?.id}`)
    await kairo.say('sí')
    await kairo.tick()
    expect(await kairo.say('cómo va el trabajo')).toContain('en cola')
  })

  it('si Claude no cambió nada, lo dice y termina', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    // Sin aprobación, aunque el texto diga lo contrario.
    state.ends('hecha', 'Cambié 3 archivos.')
    const text = await kairo.tick()
    expect(text).toContain('Claude no cambió nada')
    expect(text).not.toContain('npm test')
    expect(flow(state)).toBeNull()
  })

  it('uno a la vez', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    const second = await kairo.say('en Mi Tienda: otra cosa')
    expect(second).toContain('Ya hay un trabajo abierto')
    expect(second).toContain('deja el trabajo')
    await kairo.tick()
    expect(state.orders).toHaveLength(1)
  })

  it('un proyecto que no está aprobado se trata como siempre', async () => {
    const state = world()
    const kairo = await open(state)
    expect(await kairo.say('en la tienda, comprar pan')).toContain('(s/n)')
    expect(await kairo.say(`en otro, ${'x'.repeat(600)}`)).toContain('demasiado largo')
    expect(flow(state)).toBeNull()
    expect(await state.last()).toBeUndefined()
  })

  it('admite 4000 caracteres y no convierte «/…» en un comando', async () => {
    const state = world()
    const kairo = await open(state)
    expect(await kairo.say('en mi tienda, /push')).toContain('no puede empezar por «/»')
    expect(await kairo.say('en mi tienda, /commit x con opus')).toContain('No anoté nada')
    expect(await kairo.say(`en mi tienda, ${'x'.repeat(4001)}`)).toContain('4000')
    expect(flow(state)).toBeNull()
    expect(await kairo.say(`en mi tienda, ${'x'.repeat(4000)}`)).toContain('Orden anotada')
  })

  it('«cómo va» solo lee, y las frases sin trabajo lo dicen', async () => {
    const state = world()
    const kairo = await open(state)
    for (const line of ['cómo va el trabajo', 'sigue con el trabajo', 'deja el trabajo']) {
      expect(await kairo.say(line)).toContain('No hay ningún trabajo')
    }
    await kairo.say(START)
    await kairo.tick()
    const before = state.values.get('flujo')
    expect(await kairo.say('¿Cómo va el trabajo?')).toContain('en cola')
    expect(state.values.get('flujo')).toBe(before)
  })

  it('no consulta la nube en cada tic', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    const reads = state.net.reads
    await kairo.tick()
    await kairo.tick()
    expect(state.net.reads).toBe(reads)
  })

  it('sin conexión conserva el flujo y reintenta en otro tic', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.asks('aplicar-cambios')
    state.net.offline = true
    expect(await kairo.tick()).toBe('')
    expect(flow(state)).toMatchObject({ phase: 'orden' })
    state.net.offline = false
    expect(await kairo.tick()).toContain('¿Aprobar?')
  })

  it('al cerrar y volver a entrar continúa en cada etapa, sin duplicar órdenes', async () => {
    const state = world()
    const reopen = async () => {
      const kairo = await open(state)
      return { kairo, text: await kairo.tick() }
    }
    await (await open(state)).say(START)
    await (await reopen()).kairo.tick()
    state.asks('aplicar-cambios')
    state.events.splice(0)
    const approval = await reopen()
    expect(approval.text).toContain('¿Aprobar?')
    await approval.kairo.say('sí')
    state.ends('hecha')
    state.events.splice(0)
    expect((await reopen()).text).toContain('¿Corro `npm test`?')
    const offered = await reopen()
    expect(offered.text).toContain('¿Corro `npm test`?')
    await offered.kairo.say('no')
    expect((await reopen()).text).toContain('¿Hago el commit')
    expect(state.orders).toHaveLength(1)
  })

  it('sin entrar no pregunta', async () => {
    const state = world()
    await applied(state, await open(state))
    const closed = await open(state, { login: false })
    expect(await closed.tick()).toBe('')
  })

  it('si se cerró antes de anotar la orden, no la crea de nuevo', async () => {
    const state = world()
    state.values.set('flujo', JSON.stringify({ project: 'mi tienda', request: 'algo', step: 'cambios', phase: 'orden', orderId: uuid(99) }))
    const kairo = await open(state)
    expect(await kairo.tick()).toContain('No encuentro la orden')
    expect(flow(state)).toBeNull()
    expect(await state.last()).toBeUndefined()
  })

  it('«deja el trabajo» cancela su orden; sin conexión no lo olvida', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.net.offline = true
    expect(await kairo.say('deja el trabajo')).toContain('No dejé el trabajo')
    expect(flow(state)).not.toBeNull()
    state.net.offline = false
    const order = state.orders[0]
    if (order) order.effectStarted = true
    const left = await kairo.say('deja el trabajo')
    expect(left).toContain('ya había empezado a tener efectos')
    expect(left).toContain('No deshago nada')
    expect(state.orders[0]?.status).toBe('cancelada')
    expect(flow(state)).toBeNull()
  })

  it('«deja el trabajo» con la orden ya terminada o sin orden', async () => {
    const state = world()
    const kairo = await open(state)
    await applied(state, kairo)
    expect(await kairo.say('deja el trabajo')).toContain('No deshago nada')
    expect(flow(state)).toBeNull()
    await kairo.say(START)
    await kairo.tick()
    const order = state.orders.at(-1)
    if (order) order.status = 'fallida'
    expect(await kairo.say('deja el trabajo')).toContain('ya había terminado')
    expect(flow(state)).toBeNull()
  })

  it('Opus nunca por omisión; «con Opus» anota el permiso para esa orden', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    expect(state.values.has('permisos-opus')).toBe(false)
    await kairo.say('deja el trabajo')
    expect(await kairo.say(`${START} con Opus`)).toContain('Con Opus')
    const order = await state.last()
    expect(order?.request).toBe('Cambia el TÍTULO del menú')
    expect(state.values.get('permisos-opus')).toContain(order?.id)
  })

  it('tras un error de Claude ofrece Opus y, con «sí», crea otra orden', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.values.set('fallos-claude', JSON.stringify([state.orders[0]?.id]))
    state.ends('fallida', 'Claude no pudo responder.')
    expect(await kairo.tick()).toContain('¿Lo intento con Opus?')
    expect(state.values.has('permisos-opus')).toBe(false)
    await kairo.say('sí')
    await kairo.tick()
    expect(state.orders).toHaveLength(2)
    expect(state.values.get('permisos-opus')).toBe(JSON.stringify([state.orders[1]?.id]))
    // Si Opus también falla, no se vuelve a ofrecer.
    state.values.set('fallos-claude', JSON.stringify([state.orders[1]?.id]))
    state.ends('fallida')
    expect(await kairo.tick()).not.toContain('Opus')
  })

  it('un rechazo de las reglas no ofrece Opus', async () => {
    const state = world()
    const kairo = await open(state)
    await kairo.say(START)
    await kairo.tick()
    state.ends('fallida', 'Ese repositorio todavía no tiene ningún commit.')
    const text = await kairo.tick()
    expect(text).toContain('ningún commit')
    expect(text).not.toContain('Opus')
  })

  it.each(['{', '{"step":"push"}', '{"project":"x","request":"y","step":"cambios","phase":"orden","orderId":null}'])(
    'un estado dañado se ignora y se olvida: %s',
    async (damaged) => {
      const state = world()
      state.values.set('flujo', damaged)
      const kairo = await open(state)
      expect(await kairo.tick()).toBe('')
      expect(state.values.get('flujo')).toBe('')
      expect(await kairo.say(START)).toContain('Orden anotada')
    },
  )

  it.each<[string, Options, string]>([
    ['teléfono', { device: 'telefono' }, 'teléfono'],
    ['--ahora', { patch: { simulation: { advance: () => {} }, work: undefined } }, '--ahora'],
    ['--sin-trabajo', { patch: { work: undefined } }, '--sin-trabajo'],
    ['sin nube', { patch: { cloud: null, queue: null }, login: false }, 'Supabase'],
    ['sin sesión', { login: false }, '/entrar'],
  ])('en %s dice por qué y no guarda nada', async (_name, options, why) => {
    const state = world()
    const kairo = await open(state, options)
    expect(await kairo.say(START)).toContain(why)
    expect(flow(state)).toBeNull()
    expect(await state.last()).toBeUndefined()
  })

  it('el mensaje de commit es una línea de hasta 72 caracteres', () => {
    expect(commitMessage('arregla esto.\ny aquello')).toBe('arregla esto')
    const long = commitMessage('palabra '.repeat(30))
    expect(long.length).toBeLessThanOrEqual(72)
    expect(long.endsWith('palabra')).toBe(true)
    expect(commitMessage('x'.repeat(100))).toHaveLength(72)
  })
})
