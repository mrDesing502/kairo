import { proposePlan, type runClaude } from '@kairo/agent'
import {
  durationText,
  editTask,
  planQueue,
  PROPOSAL_MAX_TASKS,
  readChoice,
  splitTask,
  stillApplies,
  taskLogSchema,
  taskSchema,
  wallClock,
  type AnyRec,
  type Clock,
  type ProposedChange,
  type Task,
} from '@kairo/core'
import { planAfterChanges, planOrder, savePlanOrder, type PlanDeps } from './plan.js'

export type ProposalQuestion = { kind: 'propuesta'; changes: ProposedChange[] }

type Deps = PlanDeps & {
  clock: Clock
  newId: () => string
  syncLater: () => void
  /** `null`: aquí no se llama a Claude. */
  planner: typeof runClaude | null
  announce?: (text: string) => void
}

const UNCHANGED = 'No cambié nada; /plan sigue funcionando.'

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
  const { store, device, now, clock, newId, syncLater, planner, announce } = deps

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

  return {
    async propose(): Promise<{ text: string; ask?: ProposalQuestion }> {
      if (!planner || device === 'telefono') {
        return { text: 'Aquí no puedo preguntar a Claude (teléfono o --ahora). /plan sigue funcionando.' }
      }
      const tasks = await loadTasks()
      const day = wallClock(now()).date
      const all = planQueue(tasks, device, day, await planOrder(deps))
      if (all.length === 0) return { text: 'No hay tareas abiertas para proponer.' }
      announce?.('Preguntando a Claude…')
      const request = {
        queue: all.slice(0, PROPOSAL_MAX_TASKS),
        done: tasks.filter((task) => task.fields.status === 'hecha'),
        logs: await loadLogs(),
        device,
        day,
      }
      const result = await proposePlan(request, planner)
      if (!result.ok) {
        const detail = result.reason === 'cancelado' ? 'Claude tardó más de 60 s y lo cancelé.' : result.detail
        return { text: `${detail} ${UNCHANGED}` }
      }
      const cut = all.length > PROPOSAL_MAX_TASKS ? `\nSolo le mandé las primeras ${PROPOSAL_MAX_TASKS} de ${all.length} tareas.` : ''
      const { changes } = result
      if (changes.length === 0) return { text: `Claude no propone cambios.${cut}` }
      const text = [
        'Propuesta de Claude (nada cambia hasta que respondas):',
        ...changes.flatMap((change, index) => changeLines(change, index + 1)),
        `Responde «sí» para todo, «1,3» para solo esos o «no» para descartar.${cut}`,
      ]
      return { text: text.join('\n'), ask: { kind: 'propuesta', changes } }
    },

    /** `null` si la línea no contesta: la propuesta se descarta y la línea es una orden nueva. */
    async answer({ changes }: ProposalQuestion, line: string): Promise<{ text: string; ask?: ProposalQuestion } | null> {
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
