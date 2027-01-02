import {
  completeTask, createClock, createMemoryStore, createTask, editTask,
  type AnyRec, type Task, type TaskFields,
} from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createOpenboardBridge } from './bridge.js'
import { OpenboardError } from './client.js'
import type { Card, CardChange, Change, Connection } from './schemas.js'
import type { TaskBoard } from './task-board.js'

const NOW = Date.parse('2027-01-01T12:00:00.000Z')

/** Un tablero en memoria que se comporta como lo comprobado en OpenBoard. */
function fakeBoard(time: () => number) {
  const projects: { key: string; id: string; name: string }[] = []
  const cards = new Map<string, Card>()
  const links: Connection[] = []
  const log: Change[] = []
  const writes: string[] = []
  let position = 0
  let made = 0

  const note = (actor: string, entity: string, id: string, op: string, extra: Partial<Change> = {}) =>
    void log.push({ seq: log.length + 1, at: time(), actor, entity, entity_id: id, op, ...extra })
  const find = (id: string) => {
    const card = cards.get(id)
    if (!card) throw new OpenboardError('rechazado', 'no está')
    return card
  }
  const project = (name: string, actor = 'otro') => {
    let found = projects.find((each) => each.name === name)
    if (!found) {
      found = { key: `P${(made += 1)}`, id: `pid${made}`, name }
      projects.push(found)
      note(actor, 'project', found.id, 'create', { new: { name } })
    }
    return { key: found.key, name, lanes: [], open_tasks: 0, done_tasks: 0 }
  }
  const add = (actor: string, key: string, fields: Partial<Card>) => {
    const id = `${key}-${(made += 1)}`
    const card: Card = {
      id, title: 'x', notes: '', status: 'todo', lane: '', priority: 'none', due: null, archived: false,
      project: projects.find((each) => each.key === key)?.name ?? '', created_at: time(), completed_at: null, ...fields,
    }
    cards.set(id, card)
    note(actor, 'task', `u${id}`, 'create')
    return card
  }
  const unlink = (actor: string, id: string) => {
    const at = links.findIndex((link) => link.id === id)
    if (at >= 0) links.splice(at, 1)
    note(actor, 'outside', `l${id}`, 'delete')
  }
  const connect = (id: string, outsideId: string, agreed: unknown) => {
    find(id)
    if (links.some((link) => link.outside_id === outsideId && link.id !== id)) {
      throw new OpenboardError('ya_enlazada', 'ya', id)
    }
    const link = { id, connector: 'kairo', outside_id: outsideId, agreed, updated_at: time(), url: '' }
    links.push(link)
    note('kairo', 'outside', `l${id}`, 'create', { new: { connector: 'kairo', outside_id: outsideId, task_id: `u${id}` } })
    return link
  }
  const update = (actor: string, id: string, patch: Record<string, unknown>) => {
    const card = find(id)
    Object.assign(card, patch)
    for (const field of Object.keys(patch)) {
      note(actor, 'task', `u${id}`, 'set', { field: field === 'due' ? 'due_date' : field })
    }
  }

  const api: TaskBoard = {
    changes: async () => log.filter((each) => each.seq > position && each.actor !== 'kairo'),
    history: async () => [...log],
    connections: async () => structuredClone(links),
    projects: async () => projects.map(({ name }) => project(name)),
    tasks: async (key) =>
      structuredClone([...cards.values()]).filter((card) => card.id.startsWith(`${key}-`) && !card.archived)
        .map((card) => ({ ...card, has_notes: false })),
    getTasks: async (ids) => structuredClone(ids.map(find)),
    createProject: async (name) => {
      writes.push('createProject')
      return project(name, 'kairo')
    },
    createLinked: async ({ project: key, outsideId, agreed, due, ...fields }, replaces) => {
      writes.push('createLinked')
      if (replaces) unlink('kairo', replaces)
      const card = add('kairo', key, { ...fields, due: due || null })
      connect(card.id, outsideId, agreed)
      return structuredClone(card)
    },
    write: async (id, { restore, patch, archive }: CardChange, agreed) => {
      writes.push('write')
      const card = find(id)
      if (restore) card.archived = false
      update('kairo', id, { ...patch, ...(patch?.due === '' ? { due: null } : {}) })
      if (archive) card.archived = true
      const link = links.find((each) => each.id === id)
      if (link) link.agreed = agreed
    },
    link: async (id, outsideId, agreed) => {
      writes.push('link')
      return connect(id, outsideId, agreed)
    },
    setAgreed: async (id, agreed) => {
      writes.push('setAgreed')
      const link = links.find((each) => each.id === id)
      if (!link) throw new OpenboardError('rechazado', 'sin enlace')
      link.agreed = agreed
      return link
    },
    savePosition: async (seq) => {
      writes.push('savePosition')
      position = seq
    },
  }

  return {
    api, cards, links, writes, project, unlink,
    position: () => position,
    add: (name: string, fields: Partial<Card>) => add('otro', project(name).key, fields),
    edit: (id: string, patch: Partial<Card>) => update('otro', id, patch),
    remove(id: string) {
      cards.delete(id)
      unlink('otro', id)
      note('otro', 'task', `u${id}`, 'delete')
    },
  }
}

function setup() {
  let time = NOW
  const tick = () => (time += 1000)
  const board = fakeBoard(() => time)
  const store = createMemoryStore()
  const clock = createClock('mac', () => time)
  let ids = 0
  const api = { ...board.api }
  const bridge = () =>
    createOpenboardBridge({
      api, store, clock, device: 'mac', now: () => new Date(time), newId: () => `nueva-${(ids += 1)}`,
    })
  const pass = (with_ = bridge()) => {
    tick()
    return with_.pass()
  }
  const tasks = async () => (await store.list('task')) as unknown as Task[]
  const only = async () => {
    const [task, ...rest] = await tasks()
    if (!task || rest.length > 0) throw new Error('se esperaba una sola tarea')
    return task
  }
  const add = async (title: string, fields: Partial<TaskFields> = {}) => {
    tick()
    const made = createTask({ title, ...fields }, { id: `k-${(ids += 1)}`, createdAt: new Date(time).toISOString(), clock })
    await store.saveLocal(made as unknown as AnyRec)
  }
  const edit = async (change: (task: Task) => Task) => {
    tick()
    await store.saveLocal(change(await only()) as unknown as AnyRec)
  }
  const card = () => {
    const [found, ...rest] = [...board.cards.values()]
    if (!found || rest.length > 0) throw new Error('se esperaba una sola tarjeta')
    return found
  }
  return { api, board, store, clock, bridge, pass, tick, tasks, only, add, edit, card }
}

describe('puente · copia', () => {
  it('crea la tarjeta de una tarea y no repite nada en la siguiente pasada', async () => {
    const w = setup()
    await w.add('Pagar', { project: 'Banco', priority: 3 })
    await w.add('Vieja', { status: 'archivada' })
    await expect(w.pass()).resolves.toEqual({ changed: true, failed: 0 })
    const card = w.card()
    expect(card).toMatchObject({ title: 'Pagar', project: 'Banco', priority: 'low', status: 'todo' })
    expect((await w.tasks()).find((t) => t.fields.title === 'Pagar')?.fields.openboardId).toBe(card.id)

    w.board.writes.length = 0
    await expect(w.pass()).resolves.toEqual({ changed: false, failed: 0 })
    expect(w.board.writes).toEqual([])
  })

  it('sin novedades, la pasada cuesta una sola llamada', async () => {
    const w = setup()
    await w.add('Pagar')
    const bridge = w.bridge()
    await w.pass(bridge)
    await w.pass(bridge)
    let calls = 0
    w.api.connections = async () => {
      calls += 1
      return w.board.api.connections()
    }
    await expect(w.pass(bridge)).resolves.toEqual({ changed: false, failed: 0 })
    expect(calls).toBe(0)
    await w.edit((t) => editTask(t, { notes: 'n' }, w.clock))
    await w.pass(bridge)
    expect(calls).toBe(1)
    expect(w.card().notes).toBe('n')
  })

  it('trae una tarjeta con sellos de cuando nació', async () => {
    const w = setup()
    w.board.add('Casa', { title: 'Del tablero', status: 'doing' })
    const born = w.card().created_at
    w.tick()
    await w.pass()
    const task = await w.only()
    expect(task.fields).toMatchObject({ title: 'Del tablero', project: 'Casa', status: 'en_curso', source: 'texto' })
    expect(Number(task.stamps.title.slice(0, 15))).toBe(born)
    expect(w.board.links.map((link) => link.outside_id)).toEqual([task.id])
  })

  it('no trae lo hecho ni lo archivado sin enlace', async () => {
    const w = setup()
    w.board.add('Casa', { status: 'done' })
    w.board.add('Casa', { archived: true })
    await w.pass()
    expect(await w.tasks()).toEqual([])
    expect(w.board.links).toEqual([])
  })

  it('completa en Kairo y guarda antes de escribir en el tablero', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.tick()
    w.board.edit(w.card().id, { status: 'done' })
    w.api.setAgreed = async () => {
      throw new OpenboardError('sin_respuesta', 'corte')
    }
    await expect(w.pass()).rejects.toThrow('corte')
    expect((await w.only()).fields.status).toBe('hecha')
  })

  it('lee otra vez la tarea antes de editarla', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.tick()
    w.board.edit(w.card().id, { notes: 'del tablero' })
    const bridge = w.bridge()
    w.api.getTasks = async (ids) => {
      // La persona escribe mientras se leen las tarjetas.
      await w.edit((t) => editTask(t, { priority: 1 }, w.clock))
      return w.board.api.getTasks(ids)
    }
    await w.pass(bridge)
    expect((await w.only()).fields).toMatchObject({ notes: 'del tablero', priority: 1 })
    expect(w.card().priority).toBe('high')
  })

  it('sin acuerdo legible, gana el más reciente', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    const link = w.board.links[0]
    if (link) link.agreed = { otra: 'forma' }
    await w.edit((t) => editTask(t, { title: 'De Kairo' }, w.clock))
    w.tick()
    w.board.edit(w.card().id, { title: 'Del tablero' })
    await w.pass()
    expect((await w.only()).fields.title).toBe('Del tablero')
  })
})

describe('puente · repetidas', () => {
  const weekly: Partial<TaskFields> = { dueOn: '2027-01-04', repeat: { every: 'semana' } }

  it('completar en el tablero crea la siguiente, la pasada siguiente su tarjeta y la otra nada', async () => {
    const w = setup()
    await w.add('Basura', weekly)
    const bridge = w.bridge()
    await w.pass(bridge)
    w.board.edit(w.card().id, { status: 'done' })

    await expect(w.pass(bridge)).resolves.toEqual({ changed: true, failed: 0 })
    const following = (await w.tasks()).find((task) => task.id === 'rep:1:k-1')
    expect(following?.fields).toMatchObject({ status: 'pendiente', dueOn: '2027-01-11' })
    expect(w.board.cards.size).toBe(1)

    await w.pass(bridge)
    expect(w.board.cards.size).toBe(2)
    expect(await w.tasks()).toHaveLength(2)
    const writes = w.board.writes.length
    await w.pass(bridge)
    await expect(w.pass(bridge)).resolves.toEqual({ changed: false, failed: 0 })
    expect(w.board.writes).toHaveLength(writes)
    expect(w.board.cards.size).toBe(2)
  })

  it('archivar en el tablero no crea nada', async () => {
    const w = setup()
    await w.add('Basura', weekly)
    const bridge = w.bridge()
    await w.pass(bridge)
    w.board.edit(w.card().id, { archived: true })
    await w.pass(bridge)
    await w.pass(bridge)
    expect((await w.only()).fields.status).toBe('archivada')
  })
})

describe('puente · fallos', () => {
  it('un elemento rechazado no impide los demás, se cuenta y se reintenta', async () => {
    const w = setup()
    await w.add('Mala', { project: 'Mala' })
    await w.add('Buena')
    const bridge = w.bridge()
    w.api.createProject = async (name) => {
      if (name === 'Mala') throw new OpenboardError('rechazado', 'no')
      return w.board.api.createProject(name)
    }
    await expect(w.pass(bridge)).resolves.toEqual({ changed: true, failed: 1 })
    expect([...w.board.cards.values()].map((card) => card.title)).toEqual(['Buena'])
    w.api.createProject = w.board.api.createProject
    await expect(w.pass(bridge)).resolves.toMatchObject({ failed: 0 })
    expect(w.board.cards.size).toBe(2)
  })

  it.each(['no_instalado', 'sin_tablero', 'sin_respuesta', 'respuesta_invalida'] as const)(
    '«%s» corta la pasada sin guardar la posición',
    async (code) => {
      const w = setup()
      w.board.add('Casa', { title: 'a' })
      w.api.link = async () => {
        throw new OpenboardError(code, 'fallo')
      }
      await expect(w.pass()).rejects.toThrow('fallo')
      expect(w.board.position()).toBe(0)
    },
  )

  it('si el almacén falla, la posición no avanza', async () => {
    const w = setup()
    w.board.add('Casa', { title: 'a' })
    w.store.saveLocal = async () => {
      throw new Error('disco')
    }
    await expect(w.pass()).rejects.toThrow('disco')
    expect(w.board.position()).toBe(0)
  })

  it('no toca una tarea que esta versión no entiende', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    const record = (await w.store.list('task'))[0] as AnyRec
    await w.store.saveLocal({
      ...record,
      fields: { ...record.fields, status: 'de_otra_version' },
      stamps: { ...record.stamps, status: w.clock.tick() },
    })
    w.tick()
    w.board.edit(w.card().id, { title: 'cambia' })
    w.board.writes.length = 0
    await w.pass()
    expect(w.board.writes).toEqual(['savePosition'])
    expect((await w.store.list('task'))[0]?.fields).toMatchObject({ title: 'Pagar', status: 'de_otra_version' })
  })
})

describe('puente · tarjetas que faltan', () => {
  it('borrada después del último cambio de estado: se archiva y se queda así', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.tick()
    w.board.remove(w.card().id)
    await w.pass()
    await w.pass()
    expect((await w.only()).fields.status).toBe('archivada')
    expect(w.board.cards.size).toBe(0)
  })

  it('con un cambio de estado posterior en Kairo, se crea otra vez', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.tick()
    w.board.remove(w.card().id)
    await w.edit((t) => completeTask(t, w.clock, new Date(NOW).toISOString()))
    await w.edit((t) => editTask({ ...t, fields: { ...t.fields, status: 'pendiente', doneAt: null } }, { status: 'en_curso' }, w.clock))
    await w.pass()
    expect(w.card()).toMatchObject({ status: 'doing' })
  })

  it('sin un borrado en el historial nunca archiva', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.board.cards.clear()
    w.board.links.length = 0
    w.tick()
    w.board.project('Otro')
    await w.pass()
    expect((await w.only()).fields.status).toBe('pendiente')
    expect(w.card().title).toBe('Pagar')
  })

  it('una tarjeta que no se deja leer pero sigue listada no se da por borrada', async () => {
    const w = setup()
    await w.add('Pagar')
    await w.pass()
    w.tick()
    w.board.edit(w.card().id, { notes: 'n' })
    w.api.getTasks = async () => {
      throw new OpenboardError('rechazado', 'ocupado')
    }
    await expect(w.pass()).resolves.toMatchObject({ failed: 1 })
    expect(w.board.cards.size).toBe(1)
  })
})
