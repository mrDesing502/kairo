import { describe, expect, it } from 'vitest'
import { createClock } from '../record/stamp.js'
import { nextTask, rankTasks } from '../tasks/next.js'
import { createTask, type Task, type TaskFields } from '../tasks/task.js'
import { createTaskLog, type TaskLog } from '../tasks/time.js'
import {
  cleanProposal,
  readChoice,
  readPlanOrder,
  splitTask,
  stillApplies,
  type ProposalAnswer,
  type ProposedChange,
} from './proposal.js'

const DAY = '2026-12-28'
const clock = createClock('pc', () => 1)

let ids = 0
const task = (title: string, patch: Partial<TaskFields> = {}): Task => {
  ids += 1
  const createdAt = new Date(Date.parse('2026-12-27T00:00:00.000Z') + ids * 1000).toISOString()
  return createTask({ title, ...patch }, { id: title, createdAt, clock })
}
const log = (id: string, minutes: number): TaskLog => {
  const start = '2026-12-28T12:00:00.000Z'
  const end = new Date(Date.parse(start) + minutes * 60_000).toISOString()
  return createTaskLog({ task: id, device: 'pc', start, end }, { id: `log-${id}-${minutes}`, createdAt: start, clock })
}

const EMPTY: ProposalAnswer = { durations: [], splits: [], order: [] }
const clean = (answer: Partial<ProposalAnswer>, queue: Task[], logs: TaskLog[] = []) =>
  cleanProposal({ ...EMPTY, ...answer }, { queue, logs, device: 'pc', day: DAY, cleanTitle: (text) => text.trim() })
const parts = (...minutes: number[]) => minutes.map((each, index) => ({ title: `parte ${index + 1}`, minutes: each }))
const short = (changes: ProposedChange[]) =>
  changes.map((change) => {
    if (change.kind === 'orden') return `orden ${change.tasks.map(({ id }) => id).join(',')}`
    if (change.kind === 'duracion') return `duracion ${change.task.id} ${change.minutes}`
    return `dividir ${change.task.id} ${change.parts.length}`
  })

describe('cleanProposal · duración', () => {
  const a = task('sin')
  const b = task('estimada', { estimateMinutes: 30 })

  it('solo para lo no estimado, entre 5 y 480 minutos enteros', () => {
    expect(short(clean({ durations: [{ task: 1, minutes: 45 }, { task: 2, minutes: 45 }] }, [a, b]))).toEqual(['duracion sin 45'])
    for (const minutes of [4, 481, 30.5, -1]) expect(clean({ durations: [{ task: 1, minutes }] }, [a])).toEqual([])
    for (const minutes of [5, 480]) expect(clean({ durations: [{ task: 1, minutes }] }, [a])).toHaveLength(1)
  })

  it('en una excedida es el total nuevo y debe superar lo medido', () => {
    const logs = [log('estimada', 40)]
    expect(clean({ durations: [{ task: 1, minutes: 40 }] }, [b], logs)).toEqual([])
    expect(short(clean({ durations: [{ task: 1, minutes: 41 }] }, [b], logs))).toEqual(['duracion estimada 41'])
  })

  it('ignora números que no existen o repetidos', () => {
    const answer = { durations: [{ task: 0, minutes: 10 }, { task: 9, minutes: 10 }, { task: 1, minutes: 10 }, { task: 1, minutes: 20 }] }
    expect(short(clean(answer, [a]))).toEqual(['duracion sin 10'])
  })
})

describe('cleanProposal · división', () => {
  const a = task('grande', { estimateMinutes: 300 })

  it('de 2 a 6 partes de 10 a 240 minutos con título', () => {
    const split = (list: { title: string; minutes: number }[]) => clean({ splits: [{ task: 1, parts: list }] }, [a])
    expect(short(split(parts(10, 240)))).toEqual(['dividir grande 2'])
    expect(split(parts(30))).toEqual([])
    expect(split(parts(30, 30, 30, 30, 30, 30, 30))).toEqual([])
    expect(split(parts(30, 9))).toEqual([])
    expect(split(parts(30, 241))).toEqual([])
    expect(split(parts(30, 30.5))).toEqual([])
    expect(split([{ title: '  ', minutes: 30 }, { title: 'b', minutes: 30 }])).toEqual([])
    expect(split([{ title: 'x'.repeat(201), minutes: 30 }, { title: 'b', minutes: 30 }])).toEqual([])
  })

  it('nunca en las que se repiten ni en las que ya tienen tiempo medido', () => {
    const repeated = task('diaria', { dueOn: DAY, repeat: { every: 'dia' } })
    const splits = [{ task: 1, parts: parts(30, 30) }]
    expect(clean({ splits }, [repeated])).toEqual([])
    expect(clean({ splits }, [a], [log('grande', 1)])).toEqual([])
  })

  it('gana a la duración de la misma tarea', () => {
    const none = task('vaga')
    const answer = { durations: [{ task: 1, minutes: 60 }], splits: [{ task: 1, parts: parts(30, 30) }] }
    expect(short(clean(answer, [none]))).toEqual(['dividir vaga 2'])
  })

  it('ignora números que no existen o repetidos', () => {
    const splits = [{ task: 7, parts: parts(30, 30) }, { task: 1, parts: parts(30, 30) }, { task: 1, parts: parts(30, 30, 30) }]
    expect(short(clean({ splits }, [a]))).toEqual(['dividir grande 2'])
  })
})

describe('cleanProposal · orden', () => {
  const [a, b, c] = [task('a1'), task('b1'), task('c1')] as [Task, Task, Task]

  it('ignora lo inválido y deja detrás lo que falte', () => {
    expect(short(clean({ order: [3, 3, 9, 0] }, [a, b, c]))).toEqual(['orden c1,a1,b1'])
  })

  it('no se propone si queda igual que ahora', () => {
    expect(clean({ order: [] }, [a, b, c])).toEqual([])
    expect(clean({ order: [1, 2, 3] }, [a, b, c])).toEqual([])
    expect(clean({ order: [1] }, [a, b, c])).toEqual([])
  })

  it('es el efectivo: lo urgente, vencido y de hoy siguen antes', () => {
    const urgent = task('urgente', { priority: 1 })
    const late = task('vencida', { dueOn: '2026-12-27' })
    const today = task('hoy', { dueOn: DAY })
    const rest = task('resto')
    expect(clean({ order: [4, 3, 2, 1] }, [urgent, late, today, rest])).toEqual([])
    const other = task('otra')
    expect(short(clean({ order: [5, 4, 3, 2, 1] }, [urgent, late, today, rest, other]))).toEqual([
      'orden urgente,vencida,hoy,otra,resto',
    ])
  })
})

describe('rankTasks con orden', () => {
  const urgent = task('u', { priority: 1 })
  const late = task('v', { dueOn: '2026-12-27' })
  const today = task('h', { dueOn: DAY })
  const top = task('t', { topOn: DAY })
  const high = task('alta', { priority: 1, dueOn: '2027-01-05' })
  const low = task('baja', { priority: 3 })
  const all = [low, high, top, today, late, urgent]
  const names = (order?: string[]) => rankTasks(all, 'pc', DAY, order).map(({ id }) => id)

  it('sin orden nada cambia', () => {
    expect(names()).toEqual(['u', 'v', 'h', 't', 'alta', 'baja'])
    expect(names([])).toEqual(names())
  })

  it('manda sobre la prioridad, pero no sobre lo urgente ni los grupos', () => {
    expect(names(['baja', 'alta', 't', 'h', 'v', 'u'])).toEqual(['u', 'v', 'h', 't', 'baja', 'alta'])
    expect(nextTask([high, low], 'pc', DAY, ['baja'])?.id).toBe('baja')
  })

  it('lo que no está en el orden va tras lo que sí', () => {
    expect(rankTasks([high, low, task('nueva', { priority: 1, dueOn: '2027-01-02' })], 'pc', DAY, ['baja']).map(({ id }) => id)).toEqual([
      'baja',
      'alta',
      'nueva',
    ])
  })
})

describe('readPlanOrder', () => {
  it('vale solo el mismo día; corrupto es como no tener orden', () => {
    const raw = JSON.stringify({ day: DAY, ids: ['a'] })
    expect(readPlanOrder(raw, DAY)).toEqual(['a'])
    expect(readPlanOrder(raw, '2026-12-29')).toEqual([])
    for (const broken of [null, '{', '[]', '{"day":"2026-12-28"}', '{"day":"2026-12-28","ids":[1]}']) {
      expect(readPlanOrder(broken, DAY)).toEqual([])
    }
  })
})

describe('readChoice', () => {
  it.each(['sí', 'si', 'S', 'Sí.'])('«%s» acepta todo', (line) => {
    expect(readChoice(line, 3)).toEqual([1, 2, 3])
  })

  it.each(['no', 'n', 'No.'])('«%s» descarta', (line) => {
    expect(readChoice(line, 3)).toBe('descartar')
  })

  it.each(['1,3', '1, 3', '1 y 3', '1 3', '3,1,3'])('«%s» elige solo esos', (line) => {
    expect(readChoice(line, 3)).toEqual([1, 3])
  })

  it('distingue un número fuera de rango de otra orden', () => {
    expect(readChoice('4', 3)).toBe('fuera')
    expect(readChoice('1,0', 3)).toBe('fuera')
    for (const line of ['', 'qué sigue', 'anota 1', '1 y medio']) expect(readChoice(line, 3)).toBeNull()
  })
})

describe('stillApplies', () => {
  const base = task('x', { estimateMinutes: 30 })
  const duration: ProposedChange = { kind: 'duracion', task: base, minutes: 60 }
  const split: ProposedChange = { kind: 'dividir', task: base, parts: parts(30, 30) }
  const edited = (patch: Partial<TaskFields>): Task => ({ ...base, fields: { ...base.fields, ...patch } })

  it('salta lo que cambió desde la propuesta', () => {
    for (const change of [duration, split]) {
      expect(stillApplies(change, base, [])).toBe(true)
      expect(stillApplies(change, undefined, [])).toBe(false)
      for (const patch of [
        { status: 'hecha' },
        { status: 'archivada' },
        { title: 'otro' },
        { estimateMinutes: 45 },
        { repeat: { every: 'dia' } },
      ] satisfies Partial<TaskFields>[]) {
        expect(stillApplies(change, edited(patch), [])).toBe(false)
      }
    }
  })

  it('con tiempo medido no se divide, y la duración debe seguir superándolo', () => {
    expect(stillApplies(split, base, [log('x', 1)])).toBe(false)
    expect(stillApplies(duration, base, [log('x', 40)])).toBe(true)
    expect(stillApplies(duration, base, [log('x', 60)])).toBe(false)
  })
})

describe('splitTask', () => {
  const original = task('informe', {
    notes: 'detalle',
    project: 'p',
    priority: 1,
    dueOn: DAY,
    dueTime: '15:00',
    remindBefore: 30,
    topOn: DAY,
    assignee: 'pc',
    source: 'voz',
    openboardId: 'card',
    snoozedUntil: '2026-12-28T20:00:00.000Z',
  })
  let next = 0
  const made = splitTask(original, parts(20, 30, 40), { clock, newId: () => `n${(next += 1)}` })

  it('hereda lo común y ocupa el sitio de la original', () => {
    const start = Date.parse(original.createdAt)
    expect(made.map(({ id, createdAt }) => [id, Date.parse(createdAt) - start])).toEqual([['n1', 0], ['n2', 1], ['n3', 2]])
    for (const { fields } of made) {
      expect(fields).toMatchObject({ project: 'p', priority: 1, dueOn: DAY, topOn: DAY, assignee: 'pc', source: 'voz', status: 'pendiente' })
      expect(fields.openboardId).toBeUndefined()
      expect(fields.snoozedUntil).toBeUndefined()
      expect(fields.repeat).toBeUndefined()
    }
    expect(made.map(({ fields }) => fields.estimateMinutes)).toEqual([20, 30, 40])
  })

  it('un solo recordatorio, en la última, y las notas en la primera', () => {
    expect(made.map(({ fields }) => fields.dueTime)).toEqual([null, null, '15:00'])
    expect(made.map(({ fields }) => fields.remindBefore ?? null)).toEqual([null, null, 30])
    expect(made.map(({ fields }) => fields.notes)).toEqual(['detalle', '', ''])
  })
})
