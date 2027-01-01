import { createClock, createMemoryStore, createTask, editTask, type TaskFields } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { loadViews } from './views'

const clock = createClock('telefono', Date.now)
const make = (id: string, fields: Partial<TaskFields> = {}, minute = 0) =>
  createTask(
    { title: id, ...fields },
    { id, createdAt: `2026-12-30T16:${String(minute).padStart(2, '0')}:00.000Z`, clock },
  )

describe('estado y conteos', () => {
  it('dice dónde está cada tarea abierta, la más reciente primero', async () => {
    const store = createMemoryStore()
    await store.applyRemote([make('nube', {}, 1), make('mac', { openboardId: 'BAN-1' }, 2)], 1)
    await store.applyRemote([make('hecha', { status: 'hecha' }), make('archivada', { status: 'archivada' })], 2)
    await store.saveLocal(make('nueva', {}, 3))
    const edited = make('editada', { openboardId: 'BAN-2' }, 4)
    await store.applyRemote([edited], 3)
    await store.saveLocal(editTask(edited, { title: 'otra' }, clock))
    const rejected = make('apartada', { openboardId: 'BAN-3' })
    await store.saveLocal(rejected)
    await store.setAside([rejected])

    const { tasks, counts } = await loadViews(store)
    expect(tasks.map((task) => [task.id, task.place, task.rejected])).toEqual([
      ['editada', 'telefono', false],
      ['nueva', 'telefono', false],
      ['mac', 'mac', false],
      ['nube', 'nube', false],
      ['apartada', 'telefono', true],
    ])
    expect(counts).toEqual({ telefono: 3, nube: 1, mac: 1 })
  })

  it('lleva la duración de la tarea', async () => {
    const store = createMemoryStore()
    await store.saveLocal(make('informe', { estimateMinutes: 90 }))
    expect((await loadViews(store)).tasks[0]?.estimateMinutes).toBe(90)
  })

  it('ignora lo que no es una tarea legible', async () => {
    const store = createMemoryStore()
    await store.applyRemote([{ ...make('rara'), fields: { title: 3 }, stamps: { title: clock.tick() } }], 1)
    expect((await loadViews(store)).tasks).toEqual([])
  })
})
