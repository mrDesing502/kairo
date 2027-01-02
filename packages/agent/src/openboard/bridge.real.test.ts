/** El puente contra el binario real: `OPENBOARD_TEST_BIN=<ruta> npx vitest run packages/agent/src/openboard`. */
import {
  completeTask, createClock, createMemoryStore, createTask, editTask, reopenTask,
  type AnyRec, type Task, type TaskFields,
} from '@kairo/core'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createOpenboardBridge } from './bridge.js'
import { OpenboardClient, OpenboardError } from './client.js'
import { fromCard, fromTask } from './map.js'
import type { Card } from './schemas.js'
import type { TaskBoard } from './task-board.js'

const program = process.env.OPENBOARD_TEST_BIN ?? ''
const WRITES = ['createProject', 'createLinked', 'write', 'link', 'setAgreed', 'savePosition'] as const
const folders: string[] = []

/** Los dos sellos (Kairo y tablero) salen del mismo reloj: sin una pausa podrían empatar. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 15))

async function world() {
  const folder = mkdtempSync(join(tmpdir(), 'kairo-puente-'))
  folders.push(folder)
  // Las carpetas personales apuntan a la temporal: el tablero por defecto queda fuera de alcance.
  const env = { ...process.env, HOME: folder, USERPROFILE: folder, APPDATA: folder, LOCALAPPDATA: folder, XDG_DATA_HOME: folder }
  let boards = 0
  let file = ''
  let real = new OpenboardClient({ program, store: join(folder, 'x.db'), env })
  async function newBoard() {
    file = join(folder, `tablero${(boards += 1)}.db`)
    writeFileSync(file, '')
    real = new OpenboardClient({ program, store: file, env })
    await real.check()
  }
  await newBoard()

  const store = createMemoryStore()
  const clock = createClock('mac', Date.now)
  let writes = 0
  /** La escritura número `at` falla, antes o después de guardarse. */
  let cut: { at: number; after: boolean } | null = null
  let ids = 0

  async function guarded<T>(error: Error, action: () => Promise<T>): Promise<T> {
    const n = (writes += 1)
    if (cut?.at === n && !cut.after) throw error
    const result = await action()
    if (cut?.at === n && cut.after) throw error
    return result
  }

  const api = new Proxy({} as TaskBoard, {
    get: (_target, name: keyof TaskBoard) => {
      const method = (real[name] as (...args: unknown[]) => Promise<unknown>).bind(real)
      if (!(WRITES as readonly string[]).includes(name)) return method
      return (...args: unknown[]) => guarded(new OpenboardError('sin_respuesta', 'corte'), () => method(...args))
    },
  })
  const bridge = () =>
    createOpenboardBridge({
      api,
      store: {
        list: (kind) => store.list(kind),
        saveLocal: (record) => guarded(new Error('corte'), () => store.saveLocal(record)),
      },
      clock,
      device: 'mac',
      now: () => new Date(),
      newId: () => `nueva-${(ids += 1)}`,
    })

  /** El comando a secas, como lo usaría la persona. */
  const other = async (args: string[], input?: string) => {
    await pause()
    return execFileSync(program, [...args, '--store', file], {
      env: { ...env, OPENBOARD_ACTOR: 'otro' }, encoding: 'utf8', input,
    })
  }

  const tasks = async () => (await store.list('task')) as unknown as Task[]
  const task = async (title: string) => {
    const found = (await tasks()).find((each) => each.fields.title === title)
    if (!found) throw new Error(`falta la tarea ${title}`)
    return found
  }
  const save = (value: Task) => store.saveLocal(value as unknown as AnyRec)
  const add = async (title: string, fields: Partial<TaskFields> = {}) => {
    const made = createTask(
      { title, ...fields },
      { id: `k-${(ids += 1)}`, createdAt: new Date().toISOString(), clock },
    )
    await save(made)
    return made
  }
  const change = async (title: string, edit: (current: Task) => Task) => {
    await pause()
    await save(edit(await task(title)))
  }

  async function cards(): Promise<Card[]> {
    const ids: string[] = []
    for (const project of await real.projects()) {
      for (const archived of [false, true]) {
        ids.push(...(await real.tasks(project.key, { archived })).map((card) => card.id))
      }
    }
    return real.getTasks(ids)
  }
  const card = async (title: string) => {
    const found = (await cards()).find((each) => each.title === title)
    if (!found) throw new Error(`falta la tarjeta ${title}`)
    return found
  }
  const addCard = async (title: string, project = 'Banco', extra: string[] = []) => {
    const existing = (await real.projects()).find((each) => each.name === project)
    const key = existing?.key ?? (await real.createProject(project)).key
    return (JSON.parse(await other(['add', key, title, ...extra])) as { id: string }).id
  }
  /** Borrar un proyecto no está en el comando: se aplica como si llegara de otro equipo. */
  async function dropProject(name: string) {
    const created = (await real.history()).find(
      (each) => each.entity === 'project' && (each.new as { name?: string } | undefined)?.name === name,
    )
    await pause()
    const at = Date.now() + 5
    const device = '0123456789abcdef'
    const line = {
      actor: 'otro', at, clock: `${at}-0000-${device}`, device, entity: 'project', entity_id: created?.entity_id,
      id: `${device}:1`, op: 'delete', origin: '', project_id: created?.entity_id, seq: 1,
    }
    await other(['apply'], `${JSON.stringify(line)}\n`)
    await pause()
  }

  /** Una pasada y, con un puente nuevo, otra que no escribe nada. */
  async function settle() {
    await pause()
    const first = await bridge().pass()
    expect(first.failed).toBe(0)
    await quiet()
    return first
  }
  async function quiet() {
    const before = [writes, await tasks(), (await real.history()).length]
    expect(await bridge().pass()).toEqual({ changed: false, failed: 0 })
    expect([writes, await tasks(), (await real.history()).length]).toEqual(before)
  }

  /** Cada tarjeta ligada a una sola tarea que dice lo mismo, y ninguna tarjeta suelta ni repetida. */
  async function inSync(expected: Record<string, TaskFields['status']>) {
    const all = await tasks()
    expect(Object.fromEntries(all.map((each) => [each.fields.title, each.fields.status]))).toEqual(expected)
    expect(all).toHaveLength(Object.keys(expected).length)
    const links = await real.connections()
    for (const found of await cards()) {
      const link = links.find((each) => each.id === found.id)
      const owner = all.find((each) => each.id === link?.outside_id)
      expect(owner, `tarjeta sin tarea: ${found.title}`).toBeDefined()
      if (owner) expect(fromCard(found)).toEqual({ ...fromTask(owner), title: fromCard(found).title })
    }
    const live = new Set((await cards()).map((each) => each.id))
    for (const each of all.filter((one) => one.fields.status === 'pendiente' || one.fields.status === 'en_curso')) {
      expect(live.has(each.fields.openboardId ?? ''), `tarea sin tarjeta: ${each.fields.title}`).toBe(true)
    }
    expect(live.size).toBeLessThanOrEqual(all.length)
  }

  return {
    get api() {
      return real
    },
    store, clock, bridge, other, tasks, task, add, change, save, cards, card, addCard, dropProject, newBoard,
    settle, quiet, inSync,
    writes: () => writes,
    cutAt: (value: typeof cut) => {
      writes = 0
      cut = value
    },
  }
}

describe.skipIf(!program)('puente con OpenBoard real', { timeout: 120_000 }, () => {
  afterAll(() => folders.forEach((folder) => rmSync(folder, { recursive: true, force: true, maxRetries: 5 })))

  it('crear, editar, completar, reabrir y archivar en cada lado', async () => {
    const w = await world()
    await w.add('Pagar la luz', { project: 'Banco', priority: 1, dueOn: '2027-01-05', notes: 'uno\ndos' })
    await w.settle()
    const id = (await w.card('Pagar la luz')).id
    await w.addCard('Desde el tablero', 'Casa', ['--priority', 'urgent', '--status', 'doing'])
    await w.settle()
    await w.inSync({ 'Pagar la luz': 'pendiente', 'Desde el tablero': 'en_curso' })
    expect((await w.task('Desde el tablero')).fields).toMatchObject({ project: 'Casa', priority: 1 })

    await w.other(['edit', id, '--title', 'Pagar el agua', '--notes', 'tres', '--priority', 'low', '--due', '2027-02-01'])
    await w.settle()
    expect((await w.task('Pagar el agua')).fields).toMatchObject({ notes: 'tres', priority: 3, dueOn: '2027-02-01' })
    await w.change('Pagar el agua', (t) => editTask(t, { title: 'Pagar internet', notes: '', priority: 2, dueOn: null }, w.clock))
    await w.settle()
    expect(await w.card('Pagar internet')).toMatchObject({ notes: '', priority: 'medium', due: null })

    const expected = async (status: TaskFields['status']) => {
      await w.settle()
      await w.inSync({ 'Pagar internet': status, 'Desde el tablero': 'en_curso' })
    }
    await w.other(['done', id])
    await expected('hecha')
    await w.other(['edit', id, '--status', 'todo'])
    await expected('pendiente')
    await w.change('Pagar internet', (t) => completeTask(t, w.clock, new Date().toISOString()))
    await expected('hecha')
    await w.change('Pagar internet', (t) => reopenTask(t, w.clock))
    await expected('pendiente')
    await w.other(['archive', id])
    await expected('archivada')
    await w.other(['restore', id])
    await expected('pendiente')
    await w.change('Pagar internet', (t) => editTask(t, { status: 'archivada' }, w.clock))
    await expected('archivada')
    await w.change('Pagar internet', (t) => editTask(t, { status: 'en_curso' }, w.clock))
    await expected('en_curso')
    // Archivar en el tablero una hecha es limpiarlo, no deshacerla.
    await w.other(['done', id])
    await w.other(['archive', id])
    await expected('hecha')
    // Archivar en Kairo una hecha la saca de «done».
    await w.change('Pagar internet', (t) => editTask(reopenTask(t, w.clock), { status: 'archivada' }, w.clock))
    await expected('archivada')
  })

  it('borrar en el tablero archiva en Kairo; un cambio de estado posterior en Kairo la vuelve a crear', async () => {
    const w = await world()
    await w.add('Borrada')
    await w.add('Reactivada')
    await w.settle()
    await w.other(['delete', (await w.card('Borrada')).id, '--yes'])
    await w.other(['delete', (await w.card('Reactivada')).id, '--yes'])
    await w.change('Reactivada', (t) => editTask(t, { status: 'en_curso' }, w.clock))
    await w.settle()
    await w.inSync({ Borrada: 'archivada', Reactivada: 'en_curso' })
    expect((await w.cards()).map((each) => each.title)).toEqual(['Reactivada'])
  })

  it('cambios en ambos lados: gana el más reciente por campo', async () => {
    const w = await world()
    await w.add('Base')
    await w.settle()
    const id = (await w.card('Base')).id
    const kairo = (title: string, edit: Partial<TaskFields>) => w.change(title, (t) => editTask(t, edit, w.clock))

    await kairo('Base', { title: 'De Kairo' })
    await w.other(['edit', id, '--title', 'Del tablero'])
    await w.settle()
    await w.inSync({ 'Del tablero': 'pendiente' })

    await w.other(['edit', id, '--title', 'Del tablero 2'])
    await kairo('Del tablero', { title: 'De Kairo 2' })
    await w.settle()
    await w.inSync({ 'De Kairo 2': 'pendiente' })

    await w.other(['edit', id, '--notes', 'nota del tablero'])
    await kairo('De Kairo 2', { priority: 1 })
    await w.settle()
    expect((await w.task('De Kairo 2')).fields).toMatchObject({ notes: 'nota del tablero', priority: 1 })
    expect(await w.card('De Kairo 2')).toMatchObject({ notes: 'nota del tablero', priority: 'high' })

    await kairo('De Kairo 2', { status: 'en_curso' })
    await w.other(['archive', id])
    await w.settle()
    await w.inSync({ 'De Kairo 2': 'archivada' })
    await w.inSync({ 'De Kairo 2': 'archivada' })
  })

  it.each([false, true])('un corte en cada escritura y un reinicio (después de guardar: %s)', async (after) => {
    for (let at = 1; ; at += 1) {
      const w = await world()
      for (const title of ['Ambos', 'Completada', 'Borrada', 'Suelta']) await w.add(title, { project: 'Banco' })
      await w.add('Sin proyecto vivo', { project: 'Tirar' })
      await w.settle()

      await w.other(['edit', (await w.card('Ambos')).id, '--notes', 'del tablero'])
      await w.change('Ambos', (t) => editTask(t, { priority: 1 }, w.clock))
      await w.change('Completada', (t) => completeTask(t, w.clock, new Date().toISOString()))
      await w.other(['delete', (await w.card('Borrada')).id, '--yes'])
      await w.other(['disconnect', (await w.card('Suelta')).id, 'kairo'])
      await w.dropProject('Tirar')
      await w.change('Sin proyecto vivo', (t) => editTask(t, { status: 'en_curso' }, w.clock))
      await w.add('Nueva en Kairo', { project: 'Casa' })
      await w.addCard('Nueva en el tablero')
      await pause()

      w.cutAt({ at, after })
      const failed = await w.bridge().pass().then(() => false, (error: unknown) => {
        expect(String(error)).toContain('corte')
        return true
      })
      w.cutAt(null)
      await w.settle()
      await w.inSync({
        Ambos: 'pendiente', Completada: 'hecha', Borrada: 'archivada', Suelta: 'pendiente',
        'Sin proyecto vivo': 'en_curso', 'Nueva en Kairo': 'pendiente', 'Nueva en el tablero': 'pendiente',
      })
      expect((await w.task('Ambos')).fields).toMatchObject({ priority: 1, notes: 'del tablero' })
      expect(await w.cards()).toHaveLength(6)
      if (!failed) {
        expect(at).toBeGreaterThan(10)
        return
      }
    }
  }, 600_000)

  it('restaurar el tablero de una copia no archiva nada', async () => {
    const w = await world()
    await w.add('Antigua')
    await w.settle()
    const copy = join(tmpdir(), `kairo-copia-${process.pid}.json`)
    await w.other(['export', copy])
    await w.add('Posterior')
    await w.add('En proyecto posterior', { project: 'Nuevo' })
    await w.settle()
    await w.change('Antigua', (t) => editTask(t, { notes: 'después de la copia' }, w.clock))
    await w.settle()
    await w.other(['import', copy, '--replace', '--yes'])
    rmSync(copy)
    await w.settle()
    await w.inSync({ Antigua: 'pendiente', Posterior: 'pendiente', 'En proyecto posterior': 'pendiente' })
    expect((await w.task('Antigua')).fields.notes).toBe('después de la copia')
    expect(await w.cards()).toHaveLength(3)
  })

  it('un tablero vacío nuevo se llena otra vez y no archiva nada', async () => {
    const w = await world()
    await w.add('Una', { project: 'Banco' })
    await w.add('Hecha')
    await w.settle()
    await w.change('Hecha', (t) => completeTask(t, w.clock, new Date().toISOString()))
    await w.settle()
    await w.newBoard()
    await w.settle()
    await w.inSync({ Una: 'pendiente', Hecha: 'hecha' })
    expect((await w.cards()).map((each) => each.title)).toEqual(['Una'])
  })

  it('borrar un proyecto archiva sus tareas y no estorba a las demás', async () => {
    const w = await world()
    await w.add('Del proyecto', { project: 'Tirar' })
    await w.add('Queda', { project: 'Banco' })
    await w.settle()
    await w.dropProject('Tirar')
    await w.other(['edit', (await w.card('Queda')).id, '--notes', 'sigue'])
    await w.settle()
    expect((await w.task('Del proyecto')).fields.status).toBe('archivada')
    expect((await w.task('Queda')).fields.notes).toBe('sigue')
  })

  it('desconectar vuelve a ligar la misma tarjeta', async () => {
    const w = await world()
    await w.add('Suelta')
    await w.settle()
    const id = (await w.card('Suelta')).id
    await w.other(['disconnect', id, 'kairo'])
    await w.settle()
    await w.inSync({ Suelta: 'pendiente' })
    expect((await w.card('Suelta')).id).toBe(id)
  })

  it('renombrar un proyecto y cambiar su clave no duplica; moverlo en Kairo no toca el tablero', async () => {
    const w = await world()
    await w.add('Pagar', { project: 'Banco' })
    await w.settle()
    const key = (await w.api.projects())[0]?.key ?? ''
    await w.other(['project-edit', key, '--name', 'Finanzas', '--key', 'FIN'])
    await w.settle()
    expect((await w.task('Pagar')).fields).toMatchObject({ project: 'Finanzas', openboardId: 'FIN-1' })
    await w.inSync({ Pagar: 'pendiente' })

    await w.change('Pagar', (t) => editTask(t, { project: 'Otro' }, w.clock))
    await w.settle()
    expect(await w.card('Pagar')).toMatchObject({ project: 'Finanzas' })
    expect((await w.task('Pagar')).fields.project).toBe('Otro')
    expect((await w.api.projects()).map((each) => each.name)).toEqual(['Finanzas'])
  })

  it('un título largo, con saltos o con «$5.00» queda intacto en el tablero', async () => {
    const w = await world()
    const long = `uno\ndos ${'x'.repeat(250)}`
    await w.addCard(long)
    await w.add('$5.00 pagar', { notes: '$1.id' })
    await w.settle()
    const titles = (await w.tasks()).map((each) => each.fields.title).sort()
    expect(titles).toEqual(['$5.00 pagar', `uno dos ${'x'.repeat(192)}`])
    expect((await w.cards()).map((each) => each.title).sort()).toEqual(['$5.00 pagar', long])
    expect((await w.card('$5.00 pagar')).notes).toBe('$1.id')
    await w.other(['edit', (await w.card(long)).id, '--notes', '$2.x'])
    await w.settle()
    expect((await w.card(long)).notes).toBe('$2.x')
  })

  it('quitar la fecha en el tablero quita también la hora', async () => {
    const w = await world()
    await w.add('Cita', { dueOn: '2027-03-01', dueTime: '15:00' })
    await w.settle()
    const id = (await w.card('Cita')).id
    await w.other(['edit', id, '--due', '2027-03-02'])
    await w.settle()
    expect((await w.task('Cita')).fields).toMatchObject({ dueOn: '2027-03-02', dueTime: '15:00' })
    await w.other(['edit', id, '--no-due'])
    await w.settle()
    expect((await w.task('Cita')).fields).toMatchObject({ dueOn: null, dueTime: null })
  })
})
