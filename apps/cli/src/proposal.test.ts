import type { ClaudeResult, runClaude } from '@kairo/agent'
import {
  createClock,
  createMemoryOutbox,
  createMemoryStore,
  createTask,
  createTaskLog,
  editTask,
  taskSchema,
  type AnyRec,
  type Device,
  type TaskFields,
} from '@kairo/core'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from './app.js'

/** Lunes 28 de diciembre a la hora de Guatemala dada. */
const at = (time: string, day = '28') => new Date(`2026-12-${day}T${time}:00.000-06:00`)

type Answer = { durations?: unknown[]; splits?: unknown[]; order?: number[] }

function setup({ time = '06:00', planner = true, device = 'pc' as Device } = {}) {
  let now = at(time)
  let ids = 0
  const store = createMemoryStore()
  const saved = new Map<string, string>()
  const clock = createClock('pc', () => now.getTime())
  let reply: ClaudeResult = { ok: true, text: '', data: { durations: [], splits: [], order: [] } }
  const run = vi.fn<typeof runClaude>(async () => reply)
  const announced: string[] = []
  const app = createApp({
    store,
    local: { get: async (key) => saved.get(key) ?? null, set: async (key, value) => void saved.set(key, value) },
    clock,
    cloud: null,
    queue: null,
    outbox: createMemoryOutbox(),
    sha256: (text) => text,
    device,
    now: () => now,
    newId: () => `id-${String((ids += 1)).padStart(3, '0')}`,
    planner: planner ? run : null,
    announce: (text) => void announced.push(text),
  })
  const say = async (line: string) => (await app.handle(line)).text
  /** Tareas con la antigüedad en el orden dado. */
  let added = 0
  const arrive = async (title: string, patch: Partial<TaskFields> = {}) => {
    added += 1
    const createdAt = new Date(at('05:00').getTime() + added * 1000).toISOString()
    const task = createTask({ title, estimateMinutes: 20, ...patch }, { id: title, createdAt, clock })
    await store.saveLocal(task as unknown as AnyRec)
  }
  const claude = (answer: Answer) => {
    reply = { ok: true, text: '', data: { durations: [], splits: [], order: [], ...answer } }
  }
  const fail = (reason: 'limite' | 'sin_sesion' | 'cancelado' | 'error') => {
    reply = { ok: false, reason, detail: `detalle ${reason}.` }
  }
  const tasks = async () => (await store.list('task')).map((record) => taskSchema.parse(record))
  const find = async (title: string) => {
    const found = (await tasks()).find((each) => each.fields.title === title)
    if (!found) throw new Error(`Sin tarea ${title}`)
    return found
  }
  const edit = async (title: string, patch: Partial<TaskFields>) =>
    store.saveLocal(editTask(await find(title), patch, clock) as unknown as AnyRec)
  const measure = async (title: string, minutes: number) => {
    const { id } = await find(title)
    const start = at('05:00').toISOString()
    const end = new Date(at('05:00').getTime() + minutes * 60_000).toISOString()
    const log = createTaskLog({ task: id, device: 'pc', start, end }, { id: `log-${title}`, createdAt: start, clock })
    await store.saveLocal(log as unknown as AnyRec)
  }
  const moveTo = (next: Date) => (now = next)
  return { say, arrive, claude, fail, tasks, find, edit, measure, moveTo, store, saved, run, announced, app }
}

const parts = [
  { title: 'índice', minutes: 30 },
  { title: 'borrador', minutes: 40 },
]

async function proposed(answer: Answer = { durations: [{ task: 1, minutes: 60 }], splits: [{ task: 2, parts }], order: [3, 2, 1] }) {
  const kairo = setup()
  await kairo.arrive('correo', { estimateMinutes: null })
  await kairo.arrive('tesis', { estimateMinutes: 120, notes: 'capítulo 1' })
  await kairo.arrive('facturas')
  kairo.claude(answer)
  const text = await kairo.say('/plan proponer')
  return { ...kairo, text }
}

describe('CLI · /plan proponer', () => {
  it('avisa, muestra un punto por cambio y no cambia nada', async () => {
    const { text, announced, saved, tasks } = await proposed()
    expect(announced).toEqual(['Preguntando a Claude…'])
    expect(text).toBe(
      [
        'Propuesta de Claude (nada cambia hasta que respondas):',
        '  1. «correo»: duración 1 h',
        '  2. «tesis»: dividir en 2 (la original se archiva)',
        '     - índice · 30 min',
        '     - borrador · 40 min',
        '  3. Orden de hoy (lo urgente, lo vencido y lo de hoy siguen antes):',
        '     - facturas',
        '     - tesis',
        '     - correo',
        'Responde «sí» para todo, «1,3» para solo esos o «no» para descartar.',
      ].join('\n'),
    )
    expect((await tasks()).map(({ fields }) => [fields.title, fields.estimateMinutes, fields.status])).toEqual([
      ['correo', null, 'pendiente'],
      ['tesis', 120, 'pendiente'],
      ['facturas', 20, 'pendiente'],
    ])
    expect(saved.size).toBe(0)
  })

  it('«sí» aplica todo: las partes ocupan el sitio de la original, que se archiva al final', async () => {
    const { say, store, tasks, find } = await proposed()
    const order: string[] = []
    const save = store.saveLocal.bind(store)
    store.saveLocal = async (record) => {
      order.push(taskSchema.safeParse(record).data?.fields.title ?? '')
      return save(record)
    }
    const text = await say('sí')
    expect(text).toContain('Listo:\n- «correo»: duración 1 h\n- «tesis»: dividida en 2; la original quedó archivada\n- Orden de hoy guardado')
    expect(text).toContain('Plan de hoy:\n  06:30–06:50 facturas\n  06:50–07:20 índice')
    expect(order.indexOf('tesis')).toBeGreaterThan(order.indexOf('borrador'))
    expect((await find('tesis')).fields.status).toBe('archivada')
    expect((await find('índice')).fields.notes).toBe('capítulo 1')
    expect(await say('/lista')).toMatch(/^- facturas.*\n- índice.*\n- borrador.*\n- correo/)
    expect(await say('qué sigue')).toContain('Sigue: facturas')
    expect(await tasks()).toHaveLength(5)
  })

  it('«1,3» aplica solo esos; el orden conserva la original', async () => {
    const { say, tasks, find } = await proposed()
    const text = await say('1 y 3')
    expect(text).not.toContain('dividida')
    expect((await find('correo')).fields.estimateMinutes).toBe(60)
    expect(await tasks()).toHaveLength(3)
    expect(await say('/lista')).toMatch(/^- facturas.*\n- tesis.*\n- correo/)
  })

  it('«no» descarta; un número fuera de rango vuelve a preguntar', async () => {
    const { say, tasks, saved } = await proposed()
    const before = JSON.stringify(await tasks())
    expect(await say('1,4')).toBe('Escribe números del 1 al 3, «sí» o «no». No cambié nada.')
    expect(await say('no')).toBe('Descarté la propuesta. No cambié nada.')
    expect(JSON.stringify(await tasks())).toBe(before)
    expect(saved.size).toBe(0)
  })

  it('otra línea es una orden nueva y la propuesta se descarta', async () => {
    const { say, find } = await proposed()
    expect(await say('qué sigue')).toContain('Sigue: correo')
    expect(await say('sí')).toContain('No entendí')
    expect((await find('correo')).fields.estimateMinutes).toBeNull()
  })

  it('salta lo que cambió mientras se decidía y lo dice', async () => {
    const { say, edit, measure, find, tasks } = await proposed()
    await edit('correo', { title: 'correo urgente' })
    await measure('tesis', 10)
    const text = await say('sí')
    expect(text).toContain('Salté «correo»: cambió desde la propuesta.')
    expect(text).toContain('Salté «tesis»: cambió desde la propuesta.')
    expect((await find('tesis')).fields.status).toBe('pendiente')
    expect(await tasks()).toHaveLength(3)
  })

  it('el orden vale solo hoy y uno corrupto se ignora', async () => {
    const { say, saved, moveTo } = await proposed()
    await say('3')
    expect(await say('qué sigue')).toContain('Sigue: facturas')
    moveTo(at('06:00', '29'))
    expect(await say('qué sigue')).toContain('Sigue: correo')
    moveTo(at('06:00'))
    saved.set('plan.order', '{')
    expect(await say('qué sigue')).toContain('Sigue: correo')
  })

  it('tras aceptar no salta un aviso de reajuste falso', async () => {
    const kairo = setup()
    await kairo.arrive('correo')
    await kairo.arrive('tesis', { priority: 1 })
    await kairo.say('/plan')
    kairo.claude({ splits: [{ task: 1, parts }] })
    await kairo.say('/plan proponer')
    await kairo.say('sí')
    expect(await kairo.app.tick()).toBe('')
  })

  it('en día libre solo resume', async () => {
    const { say } = await proposed()
    await say('día libre')
    await say('/plan proponer')
    expect(await say('1')).toBe('Listo:\n- «correo»: duración 1 h')
  })

  it('en una excedida dice el total nuevo', async () => {
    const kairo = setup()
    await kairo.arrive('informe')
    await kairo.measure('informe', 30)
    kairo.claude({ durations: [{ task: 1, minutes: 60 }] })
    expect(await kairo.say('/plan proponer')).toContain('1. «informe»: duración total 1 h (antes 20 min)')
  })

  it('sin tareas no llama a Claude; sin cambios válidos lo dice', async () => {
    const kairo = setup()
    expect(await kairo.say('/plan proponer')).toBe('No hay tareas abiertas para proponer.')
    expect(kairo.run).not.toHaveBeenCalled()
    await kairo.arrive('a')
    expect(await kairo.say('/plan proponer')).toBe('Claude no propone cambios.')
    expect(await kairo.say('sí')).toContain('No entendí')
  })

  it('no manda la próxima vez futura de una que se repite y avisa si hay más de 30', async () => {
    const kairo = setup()
    for (let index = 1; index <= 31; index += 1) await kairo.arrive(`tarea ${index}`)
    await kairo.arrive('semanal', { dueOn: '2027-01-04', repeat: { every: 'semana' } })
    expect(await kairo.say('/plan proponer')).toBe('Claude no propone cambios.\nSolo le mandé las primeras 30 de 31 tareas.')
    const prompt = kairo.run.mock.calls[0]?.[0].prompt ?? ''
    expect(prompt).toContain('"tarea 30"')
    expect(prompt).not.toContain('"tarea 31"')
    expect(prompt).not.toContain('semanal')
  })

  it.each([
    ['limite', 'detalle limite. No cambié nada; /plan sigue funcionando.'],
    ['sin_sesion', 'detalle sin_sesion. No cambié nada; /plan sigue funcionando.'],
    ['cancelado', 'Claude tardó más de 60 s y lo cancelé. No cambié nada; /plan sigue funcionando.'],
    ['error', 'detalle error. No cambié nada; /plan sigue funcionando.'],
  ] as const)('si Claude falla (%s) no cambia nada', async (reason, expected) => {
    const kairo = setup()
    await kairo.arrive('a')
    kairo.fail(reason)
    expect(await kairo.say('/plan proponer')).toBe(expected)
    expect(kairo.saved.size).toBe(0)
    expect(await kairo.say('/plan')).toContain('Plan de hoy:')
  })

  it('en simulación o en el teléfono no llama a Claude', async () => {
    const simulated = setup({ planner: false })
    const phone = setup({ device: 'telefono' })
    for (const kairo of [simulated, phone]) {
      await kairo.arrive('a')
      expect(await kairo.say('/plan proponer')).toBe('Aquí no puedo preguntar a Claude (teléfono o --ahora). /plan sigue funcionando.')
      expect(kairo.run).not.toHaveBeenCalled()
    }
  })
})
