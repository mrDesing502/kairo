import { describe, expect, it } from 'vitest'
import { createClock } from '../record/stamp.js'
import { findTasks, nextTask, rankTasks } from './next.js'
import { createTask, type Task, type TaskFields } from './task.js'

const TODAY = '2026-12-27'
const clock = createClock('pc', () => 1000)
const task = (id: string, extra: Partial<TaskFields> = {}, createdAt = '2026-12-20T00:00:00.000Z'): Task =>
  createTask({ title: id, ...extra }, { id, createdAt, clock })
const ids = (tasks: Task[]) => tasks.map((t) => t.id)

describe('rankTasks', () => {
  it('vencida, vence hoy, prioridad del día, prioridad y antigüedad', () => {
    const tasks = [
      task('nueva', {}, '2026-12-22T00:00:00.000Z'),
      task('vieja', {}, '2026-12-21T00:00:00.000Z'),
      task('alta', { priority: 1 }),
      task('top', { topOn: TODAY, priority: 3 }),
      task('topAyer', { topOn: '2026-12-26', priority: 3 }),
      task('hoy', { dueOn: TODAY, priority: 3 }),
      task('vencida', { dueOn: '2026-12-26', priority: 3 }),
      task('futura', { dueOn: '2026-12-28', priority: 3 }, '2026-12-23T00:00:00.000Z'),
    ]
    expect(ids(rankTasks(tasks, 'pc', TODAY))).toEqual([
      'alta', 'vencida', 'hoy', 'top', 'vieja', 'nueva', 'topAyer', 'futura',
    ])
    expect(nextTask(tasks, 'pc', TODAY)?.id).toBe('alta')
  })

  it('ignora hechas, archivadas y las de otro equipo; conserva las en curso', () => {
    const tasks = [
      task('hecha', { status: 'hecha' }),
      task('archivada', { status: 'archivada' }),
      task('mac', { assignee: 'mac' }),
      task('pc', { assignee: 'pc' }),
      task('curso', { status: 'en_curso' }),
    ]
    expect(ids(rankTasks(tasks, 'pc', TODAY))).toEqual(['curso', 'pc'])
  })

  it('no altera la lista recibida y sin tareas devuelve null', () => {
    const tasks = [task('b'), task('a')]
    rankTasks(tasks, 'pc', TODAY)
    expect(ids(tasks)).toEqual(['b', 'a'])
    expect(nextTask([], 'pc', TODAY)).toBeNull()
  })
})

describe('findTasks', () => {
  const tasks = [
    task('1', { title: 'Pagar el hosting de Gestia' }),
    task('2', { title: 'Pagar el hosting' }),
    task('3', { title: 'Hosting: pagar factura' }),
    task('4', { title: 'Pagar el hosting', status: 'hecha' }),
    task('5', { title: 'Pagar el hosting', status: 'archivada' }),
    task('6', { title: 'Comprar café' }),
  ]

  it('sin tildes ni mayúsculas, mejor coincidencia primero', () => {
    expect(ids(findTasks(tasks, 'PAGAR EL HOSTING.'))).toEqual(['2', '1', '3'])
    expect(ids(findTasks(tasks, 'cafe'))).toEqual(['6'])
  })

  it.each(['', '   ', '¿?', 'el', 'pagar la luz', 'host'])('«%s» no devuelve nada', (query) => {
    expect(findTasks(tasks, query)).toEqual([])
  })
})

describe('revisión: letras sueltas y desempate', () => {
  it('«plan A» no coincide con «plan B»', () => {
    const tasks = [task('b', { title: 'Revisar plan B' })]
    expect(findTasks(tasks, 'el plan A')).toEqual([])
    expect(ids(findTasks([...tasks, task('a', { title: 'Revisar plan A' })], 'el plan a'))).toEqual(['a'])
    expect(ids(findTasks([task('c', { title: 'Llamar a Carlos' })], 'llamar Carlos'))).toEqual(['c'])
  })

  it('con todo lo demás igual, desempata por id', () => {
    const same = [task('z', { title: 'Pagar' }), task('a', { title: 'Pagar' })]
    expect(ids(findTasks(same, 'pagar'))).toEqual(['a', 'z'])
  })
})

describe('lo urgente primero', () => {
  it('prioridad 1 sin fecha, de hoy o vencida va antes que todo; la futura conserva su lugar', () => {
    const tasks = [
      task('vencida', { dueOn: '2026-12-26' }),
      task('top', { topOn: TODAY }),
      task('futura', { priority: 1, dueOn: '2026-12-28' }),
      task('normal'),
      task('urgente', { priority: 1 }),
      task('urgenteHoy', { priority: 1, dueOn: TODAY }),
      task('urgenteVencida', { priority: 1, dueOn: '2026-12-20' }),
    ]
    expect(ids(rankTasks(tasks, 'pc', TODAY))).toEqual([
      'urgenteVencida', 'urgenteHoy', 'urgente', 'vencida', 'top', 'futura', 'normal',
    ])
  })
})
