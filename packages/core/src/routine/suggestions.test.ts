import { describe, expect, it } from 'vitest'
import { mergeRecord } from '../record/merge.js'
import { recordEnvelopeSchema, type AnyRec } from '../record/record.js'
import { compareStamps, createClock } from '../record/stamp.js'
import { completeTask, editTask, type Task } from '../tasks/task.js'
import {
  acceptSuggestion,
  dismissSuggestion,
  readPlanSuggestions,
  statusOf,
  suggestionId,
  suggestionSchema,
} from './suggestions.js'

// Un número por texto: corto y sin colisiones dentro de la prueba.
const hashes = new Map<string, number>()
const sha256 = (text: string) => String(hashes.get(text) ?? hashes.set(text, hashes.size).get(text))
const read = (markdown: string, ms = 1000, device = 'pc') =>
  readPlanSuggestions(markdown, 'kairo', {
    sha256,
    clock: createClock(device, () => ms),
    createdAt: new Date(ms).toISOString(),
  })
function one(ms?: number, device?: string) {
  const [first] = read('- [ ] uno', ms, device)
  if (!first) throw new Error('sin sugerencia')
  return first
}
const titles = (markdown: string) => read(markdown).map((each) => each.fields.title)

/** Como `push_records`: con el mismo sello el servidor conserva el suyo. */
function serverMerge(stored: AnyRec, incoming: AnyRec): AnyRec {
  const fields = { ...stored.fields }
  const stamps = { ...stored.stamps }
  for (const [key, stamp] of Object.entries(incoming.stamps)) {
    const mine = stamps[key]
    if (mine === undefined || compareStamps(stamp, mine) > 0) {
      fields[key] = incoming.fields[key]
      stamps[key] = stamp
    }
  }
  return { ...stored, fields, stamps }
}
const rec = (value: unknown) => value as AnyRec

describe('readPlanSuggestions', () => {
  it('lee casillas sin marcar con cualquier viñeta y sangría', () => {
    expect(titles('- [ ] uno\n* [ ] dos\n+ [ ] tres\n    - [ ] cuatro\n- [x] no\n- [X] no\n- cinco\n[ ] seis')).toEqual([
      'uno', 'dos', 'tres', 'cuatro',
    ])
  })

  it('ignora los bloques de código', () => {
    const markdown = '- [ ] antes\n```md\n- [ ] dentro\n~~~\n- [ ] sigue dentro\n```\n  ~~~~\n- [ ] otro\n~~~\n- [ ] aún\n~~~~\n- [ ] después'
    expect(titles(markdown)).toEqual(['antes', 'después'])
  })

  it('quita el formato básico sin tocar el código en línea ni los guiones bajos', () => {
    expect(titles('- [ ] **Revisar** el [plan](docs/x.md) de `src/**/*.ts` y _hoy_ ~~no~~ claim_daily __ya__')).toEqual([
      'Revisar el plan de src/**/*.ts y hoy no claim_daily ya',
    ])
  })

  it('recorta a 200 sin partir un carácter y quita repetidas y vacías', () => {
    const [long] = titles(`- [ ] ${'a'.repeat(199)}😀 y más`)
    expect(long).toBe('a'.repeat(199))
    expect(titles('- [ ] igual\n- [ ] **igual**\n- [ ] ` `\n- [ ] \u0000')).toEqual(['igual'])
    expect(titles('- [ ] con\r\n- [ ] fin de línea de Windows\r\n')).toEqual(['con', 'fin de línea de Windows'])
  })

  it('el id depende del origen y la referencia, sin ambigüedad, y el estado no se escribe', () => {
    expect(suggestionId('a:b', 'c', sha256)).not.toBe(suggestionId('a', 'b:c', sha256))
    const first = one()
    expect(first.id).toMatch(/^sug:/)
    expect(first.id).toBe(one(9000, 'telefono').id)
    expect(first.fields).not.toHaveProperty('status')
    expect(statusOf(first)).toBe('nueva')
    expect(recordEnvelopeSchema.safeParse(first).success).toBe(true)
    expect(suggestionSchema.safeParse(first).success).toBe(true)
  })

  it('una descartada no revive al leer el plan en otro equipo', () => {
    const dismissed = dismissSuggestion(one(), createClock('pc', () => 2000))
    const again = one(9000, 'telefono')
    for (const merged of [mergeRecord(dismissed, again), mergeRecord(again, dismissed)]) {
      expect(statusOf(merged)).toBe('descartada')
    }
    expect(serverMerge(rec(dismissed), rec(again)).fields.status).toBe('descartada')
  })
})

describe('acceptSuggestion', () => {
  it('crea una tarea determinista con el id de la sugerencia', () => {
    const source = one()
    const pc = acceptSuggestion(source, createClock('pc', () => 2000))
    const phone = acceptSuggestion(source, createClock('telefono', () => 9000))
    expect(pc.task).toEqual(phone.task)
    expect(pc.task.id).toBe(`task:${source.id}`)
    expect(pc.task.createdAt).toBe(source.createdAt)
    expect(pc.task.fields).toMatchObject({ title: 'uno', project: 'kairo', source: 'proyecto', status: 'pendiente' })
    expect(pc.task.stamps.title).toBe(source.stamps.title)
    expect(statusOf(pc.suggestion)).toBe('aceptada')
    expect(recordEnvelopeSchema.safeParse(pc.task).success).toBe(true)
  })

  it.each(['la misma lectura', 'lecturas distintas'])(
    'aceptar más tarde sin conexión no reabre la completada (%s)',
    (reading) => {
      const first = one()
      const second = reading === 'la misma lectura' ? first : one(9000, 'telefono')
      const clock = createClock('pc', () => 2000)
      const done = completeTask(acceptSuggestion(first, clock).task, clock, new Date(2000).toISOString())
      const edited = editTask(done, { priority: 1 }, clock)
      const late = acceptSuggestion(second, createClock('telefono', () => 99_000)).task

      const merges: Task[] = [mergeRecord(edited, late), mergeRecord(late, edited)]
      merges.push(serverMerge(rec(edited), rec(late)) as unknown as Task)
      merges.push(serverMerge(rec(late), rec(edited)) as unknown as Task)
      for (const merged of merges) expect(merged.fields).toMatchObject({ status: 'hecha', priority: 1, title: 'uno' })
    },
  )
})
