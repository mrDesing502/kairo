import { describe, expect, it } from 'vitest'
import { confirmedDeletion, editedAt, internalCard } from './history.js'
import type { Change } from './schemas.js'

const feed = (...entries: (Partial<Change> & { entity: string; op: string })[]): Change[] =>
  entries.map((each, index) => ({ seq: index + 1, at: (index + 1) * 100, actor: 'otro', entity_id: 't1', ...each }))

const CARD = { taskId: 't1', projectId: 'p1' }
const link = (outside: string, task: string) => ({
  entity: 'outside', op: 'create', entity_id: `l${task}`, project_id: 'p1',
  new: { connector: 'kairo', outside_id: outside, task_id: task },
})

describe('historial del tablero', () => {
  it('encuentra la última tarjeta que tuvo el enlace, también si se movió', () => {
    expect(internalCard(feed(link('k1', 't1')), 'k1')).toEqual(CARD)
    expect(internalCard(feed(link('k1', 't1')), 'k2')).toBeNull()
    expect(internalCard(feed(link('k1', 't1'), link('k1', 't2')), 'k1')?.taskId).toBe('t2')
    const moved = { entity: 'outside', op: 'set', entity_id: 'lt2', field: 'outside_id', new: 'k1' }
    expect(internalCard(feed(link('k9', 't2'), moved), 'k1')?.taskId).toBe('t2')
  })

  it('confirma el borrado de la tarjeta o de su proyecto solo si fue lo último', () => {
    const create = { entity: 'task', op: 'create' }
    const gone = { entity: 'task', op: 'delete' }
    const project = { entity: 'project', op: 'delete', entity_id: 'p1' }
    expect(confirmedDeletion(feed(create, gone), CARD)).toBe(200)
    expect(confirmedDeletion(feed(create, project), CARD)).toBe(200)
    expect(confirmedDeletion(feed(create, gone, create), CARD)).toBeNull()
    expect(confirmedDeletion(feed(create), CARD)).toBeNull()
    expect(confirmedDeletion([], CARD)).toBeNull()
  })

  it('lo que borra una restauración no cuenta', () => {
    const gone = { entity: 'task', op: 'delete' }
    const other = { entity: 'task', op: 'delete', entity_id: 't2' }
    const restored = { entity: 'project', op: 'create', entity_id: 'p0' }
    expect(confirmedDeletion(feed(gone, other, restored), CARD)).toBeNull()
    // Un proyecto que crea Kairo, o mucho después, no es una restauración.
    expect(confirmedDeletion(feed(gone, { ...restored, actor: 'kairo' }), CARD)).toBe(100)
    expect(confirmedDeletion(feed(gone, { ...restored, at: 60_000 }), CARD)).toBe(100)
  })

  it('la fecha de un campo es la de su último cambio ajeno', () => {
    const changes = feed(
      { entity: 'task', op: 'set', field: 'due_date' },
      { entity: 'task', op: 'set', field: 'status' },
      { entity: 'task', op: 'archive' },
      { entity: 'task', op: 'set', field: 'due_date', actor: 'kairo' },
    )
    expect(editedAt(changes, CARD, 'due')).toBe(100)
    expect(editedAt(changes, CARD, 'status')).toBe(300)
    expect(editedAt(changes, CARD, 'title')).toBeNull()
  })
})
