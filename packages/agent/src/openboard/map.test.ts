import { completeTask, createClock, createTask, type TaskFields } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { applyToTask, cardChange, fromCard, fromTask, hasConflict, merge, readAgreed, type Shared } from './map.js'
import type { Card } from './schemas.js'

const NOW = '2027-01-01T12:00:00.000Z'
const clock = createClock('mac', () => Date.parse(NOW))
const task = (fields: Partial<TaskFields> = {}) =>
  createTask({ title: 'Pagar', ...fields }, { id: 'k1', createdAt: NOW, clock })
const card = (extra: Partial<Card> = {}): Card => ({
  id: 'BAN-1', title: 'Pagar', notes: '', status: 'todo', lane: 'To Do', priority: 'none', due: null,
  archived: false, project: 'Bandeja', created_at: 1, completed_at: null, ...extra,
})
const shared: Shared = { title: 'Pagar', notes: '', project: null, priority: 2, due: null, status: 'pendiente' }

describe('forma común', () => {
  it('una tarea y su tarjeta dicen lo mismo', () => {
    expect(fromCard(card())).toEqual(shared)
    expect(fromTask(task())).toEqual(shared)
    expect(fromTask(task({ project: ' bandeja ' })).project).toBeNull()
    expect(fromCard(card({ project: ' Banco ' })).project).toBe('Banco')
  })

  it('limpia el título: una línea, 200 como mucho y sin partir un par sustituto', () => {
    expect(fromCard(card({ title: ' a\r\nb\nc ' })).title).toBe('a b c')
    const long = fromCard(card({ title: `${'a'.repeat(199)}😀 resto` })).title
    expect(long).toBe('a'.repeat(199))
    expect(fromCard(card({ title: '\u0000\uD800 ' })).title).toBe('(sin título)')
    expect(fromCard(card({ notes: 'a\u0000b\uDC00\r\n' })).notes).toBe('ab\r\n')
  })

  it.each([
    ['urgent', 1], ['high', 1], ['medium', 2], ['none', 2], ['low', 3],
  ] as const)('prioridad %s es %i', (priority, expected) => {
    expect(fromCard(card({ priority })).priority).toBe(expected)
  })

  it.each([
    ['backlog', false, 'pendiente'], ['todo', false, 'pendiente'], ['doing', false, 'en_curso'],
    ['done', false, 'hecha'], ['done', true, 'hecha'], ['doing', true, 'archivada'],
  ] as const)('%s (archivada: %s) es %s', (status, archived, expected) => {
    expect(fromCard(card({ status, archived })).status).toBe(expected)
  })

  it('lo acordado sin versión o a medias no vale', () => {
    expect(readAgreed({ v: 1, ...shared })).toEqual({ v: 1, ...shared })
    for (const value of [null, '', {}, shared, { v: 2, ...shared }, { v: 1, title: 'a' }]) {
      expect(readAgreed(value)).toBeNull()
    }
  })
})

describe('comparación a tres bandas', () => {
  const never = () => {
    throw new Error('no había conflicto')
  }

  it('copia el lado que cambió', () => {
    const k = { ...shared, title: 'De Kairo' }
    const b = { ...shared, notes: 'Del tablero' }
    expect(hasConflict(k, b, shared)).toBe(false)
    expect(merge(k, b, shared, never)).toEqual({ ...shared, title: 'De Kairo', notes: 'Del tablero' })
  })

  it('si cambiaron los dos, o no hay acuerdo, decide la fecha', () => {
    const k = { ...shared, title: 'K' }
    const b = { ...shared, title: 'B' }
    expect(hasConflict(k, b, shared)).toBe(true)
    expect(merge(k, b, shared, () => true).title).toBe('B')
    expect(merge(k, b, shared, () => false).title).toBe('K')
    expect(merge(k, shared, null, () => false).title).toBe('K')
  })

  it('el proyecto solo va del tablero a Kairo', () => {
    const moved = { ...shared, project: 'Casa' }
    expect(merge(moved, shared, shared, never).project).toBe('Casa')
    expect(merge(shared, moved, shared, never).project).toBe('Casa')
    expect(hasConflict(moved, shared, null)).toBe(false)
  })
})

describe('parche a la tarjeta', () => {
  it('lleva solo lo que cambia', () => {
    const long = card({ title: 'a'.repeat(300), priority: 'urgent', status: 'backlog' })
    const same = fromCard(long)
    expect(cardChange(long, same)).toBeNull()
    expect(cardChange(long, { ...same, notes: 'n' })).toEqual({ restore: false, archive: false, patch: { notes: 'n' } })
  })

  it('archivar una hecha la saca antes de «done»', () => {
    expect(cardChange(card({ status: 'done' }), { ...shared, status: 'archivada' }))
      .toEqual({ restore: false, archive: true, patch: { status: 'todo' } })
    expect(cardChange(card({ status: 'doing' }), { ...shared, status: 'archivada' }))
      .toEqual({ restore: false, archive: true })
  })

  it('reabrir una archivada la restaura', () => {
    expect(cardChange(card({ archived: true }), shared)).toEqual({ restore: true, archive: false })
    expect(cardChange(card({ archived: true, status: 'doing' }), shared))
      .toEqual({ restore: true, archive: false, patch: { status: 'todo' } })
  })
})

describe('cambios a la tarea', () => {
  const later = '2027-01-02T08:00:00.000Z'

  it('la misma tarea si ya dice lo mismo, aunque su título tenga saltos', () => {
    const current = task({ title: 'a\nb' })
    expect(applyToTask(current, fromTask(current), clock, later)).toBe(current)
  })

  it('quitar la fecha quita la hora; cambiarla la conserva', () => {
    const current = task({ dueOn: '2027-01-05', dueTime: '15:00' })
    expect(applyToTask(current, { ...shared, due: null }, clock, later).fields).toMatchObject({ dueOn: null, dueTime: null })
    expect(applyToTask(current, { ...shared, due: '2027-01-06' }, clock, later).fields)
      .toMatchObject({ dueOn: '2027-01-06', dueTime: '15:00' })
  })

  it('completa con la hora del tablero y reabre antes de cambiar el estado', () => {
    const done = applyToTask(task(), { ...shared, status: 'hecha' }, clock, later)
    expect(done.fields).toMatchObject({ status: 'hecha', doneAt: later })
    for (const status of ['pendiente', 'en_curso', 'archivada'] as const) {
      const next = applyToTask(completeTask(task(), clock, later), { ...shared, status }, clock, later)
      expect(next.fields).toMatchObject({ status, doneAt: null })
    }
  })
})
