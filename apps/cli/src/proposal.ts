import { proposePlan, proposeSplit, type PlannerModel, type PlanProposal, type runClaude } from '@kairo/agent'
import {
  durationText,
  editTask,
  planQueue,
  PROPOSAL_MAX_TASKS,
  readChoice,
  splitTask,
  stillApplies,
  isOpen,
  taskLogSchema,
  taskMillis,
  taskSchema,
  wallClock,
  type AnyRec,
  type Clock,
  type ProposedChange,
  type Task,
} from '@kairo/core'
import { planAfterChanges, planOrder, savePlanOrder, type PlanDeps } from './plan.js'

/** Lo que se le pide a Claude, para poder repetirlo con Opus. */
type ClaudeRequest = { action: 'proponer' } | { action: 'dividir'; id: string }

export type ProposalQuestion = { kind: 'propuesta'; changes: ProposedChange[] } | { kind: 'opus'; request: ClaudeRequest }

type ProposalReply = { text: string; ask?: ProposalQuestion }

type Deps = PlanDeps & {
  clock: Clock
  newId: () => string
  syncLater: () => void
  /** `null`: aquí no se llama a Claude. */
  planner: typeof runClaude | null
  announce?: (text: string) => void
  /** El ejecutor de este equipo está con una orden: Claude, uno a la vez. */
  busy: () => boolean
}

const UNCHANGED = 'No cambié nada; /plan sigue funcionando.'
const NOT_HERE = 'Aquí no puedo preguntar a Claude (teléfono o --ahora). /plan sigue funcionando.'
const BUSY = 'Este equipo está ocupado ejecutando una orden: prueba cuando termine. No cambié nada.'
const OFFER_OPUS = '¿Lo intento una vez con Opus? (s/n)'

function changeLines(change: ProposedChange, number: number): string[] {
  const head = `  ${number}. `
  const item = (text: string) => `     - ${text}`
  if (change.kind === 'orden') {
    return [`${head}Orden de hoy (lo urgente, lo vencido y lo de hoy siguen antes):`, ...change.tasks.map(({ fields }) => item(fields.title))]
  }
  const { title, estimateMinutes } = change.task.fields
  if (change.kind === 'dividir') {
    return [
      `${head}«${title}»: dividir en ${change.parts.length} (la original se archiva)`,
      ...change.parts.map((part) => item(`${part.title} · ${durationText(part.minutes)}`)),
    ]
  }
  const length = durationText(change.minutes)
  // Con estimación ya gastada, el número es el total y no lo que falta.
  const text = estimateMinutes === null ? `duración ${length}` : `duración total ${length} (antes ${durationText(estimateMinutes)})`
  return [`${head}«${title}»: ${text}`]
}

export function createProposalCommands(deps: Deps) {
  const { store, device, now, clock, newId, syncLater, planner, announce, busy } = deps

  const loadTasks = async (): Promise<Task[]> =>
    (await store.list('task')).flatMap((record) => taskSchema.safeParse(record).data ?? [])
  const loadLogs = async () => (await store.list('task_log')).flatMap((record) => taskLogSchema.safeParse(record).data ?? [])

  async function save(task: Task) {
    await store.saveLocal(task as unknown as AnyRec)
    syncLater()
  }

  async function apply(changes: ProposedChange[]): Promise<string> {
    const tasks = await loadTasks()
    const logs = await loadLogs()
    const ordered = changes.find((change) => change.kind === 'orden')
    let order = ordered ? ordered.tasks.map(({ id }) => id) : await planOrder(deps)
    const done: string[] = []
    const skipped: string[] = []
    let reordered = ordered !== undefined

    for (const change of changes) {
      if (change.kind === 'orden') continue
      const { id, fields } = change.task
      const current = tasks.find((task) => task.id === id)
      if (!current || !stillApplies(change, current, logs)) {
        skipped.push(`Salté «${fields.title}»: cambió desde la propuesta.`)
        continue
      }
      if (change.kind === 'duracion') {
        await save(editTask(current, { estimateMinutes: change.minutes }, clock))
        done.push(`- «${fields.title}»: duración ${durationText(change.minutes)}`)
        continue
      }
      const parts = splitTask(current, change.parts, { clock, newId })
      // Primero las partes y después se archiva: un corte a mitad nunca pierde la tarea.
      for (const part of parts) await save(part)
      await save(editTask(current, { status: 'archivada' }, clock))
      reordered ||= order.includes(id)
      order = order.flatMap((each) => (each === id ? parts.map((part) => part.id) : each))
      done.push(`- «${fields.title}»: dividida en ${parts.length}; la original quedó archivada`)
    }

    if (reordered) await savePlanOrder(order, deps)
    if (ordered) done.push('- Orden de hoy guardado')
    const summary = done.length > 0 ? ['Listo:', ...done, ...skipped] : [...skipped, 'No cambié nada.']
    return [...summary, await planAfterChanges(await loadTasks(), deps)].filter(Boolean).join('\n')
  }

  /** `null` si desde aquí se puede preguntar a Claude. */
  const claude = device === 'telefono' ? null : planner
  const unavailable = (): string | null => (claude ? null : NOT_HERE)

  function asking(model: PlannerModel) {
    announce?.(model === 'opus' ? 'Preguntando a Claude (Opus)…' : 'Preguntando a Claude…')
  }

  /** Opus se ofrece solo si Sonnet falló por un error: con límite o sin sesión tampoco respondería. */
  function failed(result: Extract<PlanProposal, { ok: false }>, request: ClaudeRequest, model: PlannerModel): ProposalReply {
    const detail = result.reason === 'cancelado' ? 'Claude tardó más de 60 s y lo cancelé.' : result.detail
    const text = `${detail} ${UNCHANGED}`
    if (model === 'opus' || result.reason !== 'error') return { text }
    return { text: `${text}\n${OFFER_OPUS}`, ask: { kind: 'opus', request } }
  }

  function proposal(changes: ProposedChange[], choices: string): ProposalReply {
    const text = [
      'Propuesta de Claude (nada cambia hasta que respondas):',
      ...changes.flatMap((change, index) => changeLines(change, index + 1)),
      choices,
    ]
    return { text: text.join('\n'), ask: { kind: 'propuesta', changes } }
  }

  async function propose(model: PlannerModel): Promise<ProposalReply> {
    if (!claude) return { text: NOT_HERE }
    const tasks = await loadTasks()
    const day = wallClock(now()).date
    const all = planQueue(tasks, device, day, await planOrder(deps))
    if (all.length === 0) return { text: 'No hay tareas abiertas para proponer.' }
    if (busy()) return { text: BUSY }
    asking(model)
    const request = {
      queue: all.slice(0, PROPOSAL_MAX_TASKS),
      done: tasks.filter((task) => task.fields.status === 'hecha'),
      logs: await loadLogs(),
      device,
      day,
    }
    const result = await proposePlan(request, claude, { model })
    if (!result.ok) return failed(result, { action: 'proponer' }, model)
    const cut = all.length > PROPOSAL_MAX_TASKS ? `\nSolo le mandé las primeras ${PROPOSAL_MAX_TASKS} de ${all.length} tareas.` : ''
    const { changes } = result
    if (changes.length === 0) return { text: `Claude no propone cambios.${cut}` }
    return proposal(changes, `Responde «sí» para todo, «1,3» para solo esos o «no» para descartar.${cut}`)
  }

  async function divide(id: string, model: PlannerModel): Promise<ProposalReply> {
    if (!claude) return { text: NOT_HERE }
    const task = (await loadTasks()).find((each) => each.id === id)
    if (!task || !isOpen(task)) return { text: 'Esa tarea ya no está abierta. No cambié nada.' }
    const { title, repeat } = task.fields
    if (repeat) return { text: `«${title}» se repite: no la divido.` }
    const logs = await loadLogs()
    if (taskMillis(logs, id) > 0) return { text: `«${title}» ya tiene tiempo medido: no la divido.` }
    if (busy()) return { text: BUSY }
    asking(model)
    const result = await proposeSplit({ task, logs, device, day: wallClock(now()).date }, claude, { model })
    if (!result.ok) return failed(result, { action: 'dividir', id }, model)
    if (result.changes.length === 0) return { text: 'Claude no propuso una división válida. No cambié nada.' }
    return proposal(result.changes, 'Responde «sí» para dividirla o «no» para descartar.')
  }

  return {
    unavailable,
    propose,
    divide,

    /** `null` si la línea no contesta: la pregunta se descarta y la línea es una orden nueva. */
    async answer(pending: ProposalQuestion, line: string): Promise<ProposalReply | null> {
      if (pending.kind === 'opus') {
        const { request } = pending
        if (/^(n|no)[.!]?$/i.test(line)) return { text: 'No cambié nada.' }
        if (!/^(s|si|sí)[.!]?$/i.test(line)) return null
        return request.action === 'proponer' ? propose('opus') : divide(request.id, 'opus')
      }
      const { changes } = pending
      const choice = readChoice(line, changes.length)
      if (choice === null) return null
      if (choice === 'descartar') return { text: 'Descarté la propuesta. No cambié nada.' }
      if (choice === 'fuera') {
        return { text: `Escribe números del 1 al ${changes.length}, «sí» o «no». No cambié nada.`, ask: { kind: 'propuesta', changes } }
      }
      return { text: await apply(changes.filter((_, index) => choice.includes(index + 1))) }
    },
  }
}
