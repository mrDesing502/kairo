/** El puente: copia entre las tareas de Kairo y el tablero solo lo que cambió desde lo último acordado. */
import {
  canonical, createClock, createTask, editTask, nextOccurrence, taskSchema,
  type AnyRec, type Clock, type Device, type Store, type Task,
} from '@kairo/core'
import { OpenboardError, type OpenboardClient } from './client.js'
import { confirmedDeletion, editedAt, internalCard, projectDeletedAt } from './history.js'
import {
  applyToTask, CARD_PRIORITY, cardChange, cleanTitle, fromCard, fromTask, hasConflict, INBOX, merge, projectName, readAgreed,
  type Agreement, type Field, type Shared,
} from './map.js'
import type { Card, Change, ListedTask, Project } from './schemas.js'

export type BridgeApi = Pick<
  OpenboardClient,
  | 'changes' | 'history' | 'connections' | 'projects' | 'tasks' | 'getTasks' | 'createProject'
  | 'createLinked' | 'write' | 'link' | 'setAgreed' | 'savePosition'
>

export type BridgeOptions = {
  api: BridgeApi
  store: Pick<Store, 'list' | 'saveLocal'>
  clock: Clock
  device: Device
  now: () => Date
  newId: () => string
}

/** `changed`: cambió algo en Kairo. `failed`: elementos que quedan para otra pasada. */
export type PassResult = { changed: boolean; failed: number }

/** Fallos de un solo elemento: no impiden copiar los demás. */
const ELEMENT_ERRORS = new Set(['rechazado', 'ya_enlazada', 'datos_invalidos'])

const STAMP_OF: Record<Field, keyof Task['fields']> = {
  title: 'title', notes: 'notes', project: 'project', priority: 'priority', due: 'dueOn', status: 'status',
}
const stampMs = (task: Task, field: Field) => Number((task.stamps[STAMP_OF[field]] ?? '').slice(0, 15))
const mark = (record: { stamps: object }) => canonical(record.stamps)
const fingerprint = (marks: Map<string, string>) => canonical([...marks].sort(([a], [b]) => (a < b ? -1 : 1)))
const marksOf = (records: AnyRec[]) => new Map(records.map((record) => [record.id, mark(record)]))
const projectKey = (cardId: string) => cardId.slice(0, cardId.lastIndexOf('-'))
const isOpen = (status: Shared['status']) => status === 'pendiente' || status === 'en_curso'

export function createOpenboardBridge({ api, store, clock, device, now, newId }: BridgeOptions) {
  /** Las tareas tal como quedaron en la última pasada completa. */
  let seen: string | null = null

  async function run(records: AnyRec[]) {
    const marks = marksOf(records)
    let changed = false
    let failed = 0
    /** Alguien tocó una tarea mientras tanto: la siguiente pasada no se salta. */
    let dirty = false

    const connections = await api.connections()
    const projects: Project[] = await api.projects()
    const listed: ListedTask[] = []
    for (const project of projects) listed.push(...(await api.tasks(project.key)))
    const listedIds = new Set(listed.map((card) => card.id))
    const keys = new Set(projects.map((project) => project.key))

    /** Una tarjeta que ya no está hace fallar el lote: se parte hasta aislarla. */
    async function readCards(ids: string[]): Promise<Card[]> {
      try {
        return await api.getTasks(ids)
      } catch (error) {
        if (!(error instanceof OpenboardError && error.code === 'rechazado')) throw error
        if (ids.length <= 1) return []
        const half = Math.ceil(ids.length / 2)
        return [...(await readCards(ids.slice(0, half))), ...(await readCards(ids.slice(half)))]
      }
    }

    let log: Change[] | null = null
    /** Se lee después de las tarjetas, y solo si hace falta. */
    const history = async () => (log ??= await api.history())

    async function attempt(action: () => Promise<void>) {
      try {
        await action()
      } catch (error) {
        if (!(error instanceof OpenboardError && ELEMENT_ERRORS.has(error.code))) throw error
        failed += 1
      }
    }

    async function readTask(id: string): Promise<Task | null> {
      const record = (await store.list('task')).find((each) => each.id === id)
      const parsed = taskSchema.safeParse(record)
      return parsed.success ? parsed.data : null
    }

    async function save(task: Task, prior: Task | null) {
      if (prior && marks.get(task.id) !== mark(prior)) dirty = true
      await store.saveLocal(task as unknown as AnyRec)
      marks.set(task.id, mark(task))
      changed = true
    }

    async function noteCard(id: string, cardId: string) {
      const task = await readTask(id)
      if (task && task.fields.openboardId !== cardId) await save(editTask(task, { openboardId: cardId }, clock), task)
    }

    async function syncPair(id: string, card: Card, agreed: Agreement | null) {
      const board = fromCard(card)
      let task = await readTask(id)
      if (!task) return
      if (hasConflict(fromTask(task), board, agreed)) {
        await history()
        // La persona puede haber escrito mientras se leía.
        task = await readTask(id)
        if (!task) return
      }
      const current = task
      const internal = log && internalCard(log, id)
      const target = merge(fromTask(current), board, agreed, (field) => {
        const at = (log && internal && editedAt(log, internal, field)) || card.created_at
        return at >= stampMs(current, field)
      })
      const completed = card.completed_at === null ? now() : new Date(card.completed_at)
      let next = applyToTask(current, target, clock, completed.toISOString())
      if (next.fields.openboardId !== card.id) next = editTask(next, { openboardId: card.id }, clock)
      const following = current.fields.status !== 'hecha' ? nextOccurrence(next) : null
      // Antes que la completada: si se corta, repetir no pierde la serie ni la duplica.
      if (following && !(await store.list('task')).some((each) => each.id === following.id)) {
        await save(following, null)
        // No entró en esta pasada: la siguiente le crea su tarjeta.
        dirty = true
      }
      // Primero Kairo: si se corta, lo acordado sigue siendo el de antes y se repite sin perder nada.
      if (next !== current) await save(next, current)

      const agreement: Agreement = { v: 1, ...target, project: board.project }
      const change = cardChange(card, target)
      if (change) await api.write(card.id, change, agreement)
      else if (canonical(agreed) !== canonical(agreement)) await api.setAgreed(card.id, agreement)
    }

    /** Una tarjeta que Kairo no tiene. Sellos de cuando nació: lo que llegue de la nube con ese id gana. */
    async function adopt(card: Card, id: string) {
      const { due, ...shared } = fromCard(card)
      const createdAt = new Date(card.created_at).toISOString()
      const doneAt = shared.status === 'hecha' ? new Date(card.completed_at ?? card.created_at).toISOString() : null
      const task = createTask(
        { ...shared, dueOn: due, doneAt, source: 'texto', openboardId: card.id },
        { id, createdAt, clock: createClock(device, () => card.created_at) },
      )
      await save(task, null)
    }

    async function createCard(task: Task, replaces?: string) {
      const shared = fromTask(task)
      const name = shared.project ?? INBOX
      let project =
        projects.find((each) => each.name === name) ??
        projects.find((each) => each.name.toLowerCase() === name.toLowerCase())
      if (!project) {
        project = await api.createProject(name)
        projects.push(project)
      }
      const agreed: Agreement = { v: 1, ...shared, project: projectName(project.name) }
      const card = await api.createLinked(
        {
          project: project.key,
          title: shared.title,
          notes: shared.notes,
          status: shared.status === 'en_curso' ? 'doing' : 'todo',
          priority: CARD_PRIORITY[shared.priority],
          due: shared.due,
          outsideId: task.id,
          agreed,
        },
        replaces,
      )
      await noteCard(task.id, card.id)
    }

    const byId = new Map(records.map((record) => [record.id, record]))
    const linkedCards = new Map(
      (await readCards(connections.map((link) => link.id))).map((card) => [card.id, card]),
    )
    /** Tareas que ya tienen su tarjeta, y enlaces que apuntan a una que no está. */
    const paired = new Set<string>()
    const dangling = new Map<string, string>()

    for (const link of connections) {
      let card = linkedCards.get(link.id)
      if (!card && listedIds.has(link.id)) {
        // Sigue en el tablero pero no se pudo leer: no es un borrado.
        paired.add(link.outside_id)
        failed += 1
        continue
      }
      if (card && !keys.has(projectKey(card.id))) {
        const changes = await history()
        const internal = internalCard(changes, link.outside_id)
        if (internal && projectDeletedAt(changes, internal) !== null) card = undefined
      }
      const found = card
      if (!found) {
        dangling.set(link.outside_id, link.id)
        continue
      }
      paired.add(link.outside_id)
      await attempt(async () => {
        if (!byId.has(link.outside_id)) return adopt(found, link.outside_id)
        await syncPair(link.outside_id, found, readAgreed(link.agreed))
      })
    }

    const linkedIds = new Set(connections.map((link) => link.id))
    const unlinked = new Map(listed.filter((card) => !linkedIds.has(card.id)).map((card) => [card.id, card]))

    for (const record of records) {
      const parsed = taskSchema.safeParse(record)
      if (!parsed.success || paired.has(record.id) || !isOpen(parsed.data.fields.status)) continue
      const task = parsed.data
      const link = dangling.get(task.id)
      const { openboardId } = task.fields
      await attempt(async () => {
        if (link === undefined && openboardId === undefined) return createCard(task)
        const candidate = link === undefined ? unlinked.get(openboardId ?? '') : undefined
        if (candidate && cleanTitle(candidate.title) === fromTask(task).title) {
          unlinked.delete(candidate.id)
          const [card] = await readCards([candidate.id])
          if (!card) return
          // Sin acuerdo: lo que difiera se decide por fecha.
          await api.link(card.id, task.id, {})
          return syncPair(task.id, card, null)
        }
        const changes = await history()
        const internal = internalCard(changes, task.id)
        const deletion = internal && confirmedDeletion(changes, internal)
        if (deletion !== null && deletion > stampMs(task, 'status')) {
          const current = await readTask(task.id)
          if (current && mark(current) === mark(task)) {
            await save(editTask(current, { status: 'archivada' }, clock), current)
          } else dirty = true
          return
        }
        await createCard(task, link)
      })
    }

    const waiting = [...unlinked.values()].filter((card) => card.status !== 'done' && !card.archived)
    for (const card of await readCards(waiting.map((card) => card.id))) {
      if (!isOpen(fromCard(card).status)) continue
      await attempt(async () => {
        const id = newId()
        // Primero el enlace: si se corta, la siguiente pasada crea la tarea con ese mismo id.
        await api.link(card.id, id, { v: 1, ...fromCard(card) })
        await adopt(card, id)
      })
    }

    return { changed, failed, print: failed === 0 && !dirty ? fingerprint(marks) : null }
  }

  return {
    async pass(): Promise<PassResult> {
      const news = await api.changes()
      const records = await store.list('task')
      if (news.length === 0 && seen === fingerprint(marksOf(records))) return { changed: false, failed: 0 }
      seen = null
      const { changed, failed, print } = await run(records)
      const position = news.at(-1)?.seq
      if (position !== undefined) await api.savePosition(position)
      seen = print
      return { changed, failed }
    },
  }
}
