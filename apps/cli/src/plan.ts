import type { LocalState } from '@kairo/agent'
import {
  createPlanRef,
  durationText,
  planDay,
  readPlanOrder,
  readPlanRef,
  replan,
  taskLogSchema,
  taskSchema,
  wallClock,
  type DayPlan,
  type Device,
  type PlanBasis,
  type PlanChange,
  type PlanInput,
  type PlanLeftover,
  type PlanPiece,
  type Replan,
  type Store,
  type Task,
} from '@kairo/core'
import { loadDays } from './days.js'

const MAX_LEFTOVER = 10
const MAX_NOTICE = 3
/** La referencia del día: lo que se vio al pedir `/plan`. Solo en este equipo. */
const PLAN_REFERENCE = 'plan.reference'
/** El orden aceptado de una propuesta, con su día. Solo en este equipo: no se sincroniza. */
const PLAN_ORDER = 'plan.order'
const DAY_OFF = 'Hoy es día libre: no reparto tareas.'
const BASIS: Record<PlanBasis, string> = {
  estimada: '',
  sin_estimar: ' · sin estimar',
  excedida: ' · ya gastó lo estimado',
}

/** La medianoche que cierra el día es `24:00`. */
function endTime(instant: string): string {
  const { time } = wallClock(new Date(instant))
  return time === '00:00' ? '24:00' : time
}

function pieceLine({ task, start, end, part, parts, basis, late }: PlanPiece): string {
  const many = parts > 1 ? ` (${part} de ${parts})` : ''
  const warning = late ? ` · termina después de su hora (${task.fields.dueTime})` : ''
  return `  ${wallClock(new Date(start)).time}–${endTime(end)} ${task.fields.title}${many}${BASIS[basis]}${warning}`
}

const leftoverLine = ({ task, minutes, basis, started }: PlanLeftover) =>
  `- ${task.fields.title}: ${started ? 'faltan ' : ''}${durationText(minutes)}${BASIS[basis]}`

function planText({ pieces, leftover, available, free, optional }: DayPlan): string {
  const lines = pieces.length > 0 ? ['Plan de hoy:', ...pieces.map(pieceLine)] : []
  if (available === 0) lines.push('Hoy ya no queda tiempo de enfoque.')
  if (leftover.length > 0) {
    lines.push(`No cabe hoy (${leftover.length}):`, ...leftover.slice(0, MAX_LEFTOVER).map(leftoverLine))
    if (leftover.length > MAX_LEFTOVER) lines.push(`  y ${leftover.length - MAX_LEFTOVER} más.`)
    if (optional > 0) lines.push(`El bloque opcional daría ${durationText(optional)} más: /enfoque aceptar`)
  } else if (free > 0) lines.push(`Quedan ${durationText(free)} de enfoque libres.`)
  return lines.join('\n')
}

export type PlanDeps = { store: Store; local: LocalState; device: Device; now: () => Date }
type Deps = PlanDeps

export const planOrder = async ({ local, now }: Pick<Deps, 'local' | 'now'>) =>
  readPlanOrder(await local.get(PLAN_ORDER), wallClock(now()).date)

export const savePlanOrder = async (ids: string[], { local, now }: Deps) =>
  local.set(PLAN_ORDER, JSON.stringify({ day: wallClock(now()).date, ids }))

async function planInput(tasks: Task[], { store, local, device, now }: Deps): Promise<PlanInput> {
  const moment = now()
  const { state, blocks } = (await loadDays(store)).day(wallClock(moment).date)
  const logs = (await store.list('task_log')).flatMap((record) => taskLogSchema.safeParse(record).data ?? [])
  return { now: moment, tasks, device, blocks, state, logs, order: await planOrder({ local, now }) }
}

/** Reparte desde ahora y deja ese reparto como referencia para avisar si algo cambia. */
async function distribute(input: PlanInput, local: LocalState): Promise<string> {
  const plan = planDay(input)
  await local.set(PLAN_REFERENCE, JSON.stringify(createPlanRef(input, plan)))
  if (plan.pieces.length === 0 && plan.leftover.length === 0) return 'No hay tareas para repartir hoy.'
  return planText(plan)
}

const readReference = async ({ local, now }: Deps) => readPlanRef(await local.get(PLAN_REFERENCE), wallClock(now()).date)

/** `/plan`: se calcula al pedirlo, con lo que haya en ese momento. En día libre no guarda referencia. */
export async function showPlan(tasks: Task[], deps: Deps): Promise<string> {
  const input = await planInput(tasks, deps)
  return input.state.dayOff ? DAY_OFF : distribute(input, deps.local)
}

/** El plan tras aceptar una propuesta; en día libre no hay nada que mostrar. */
export async function planAfterChanges(tasks: Task[], deps: Deps): Promise<string> {
  const input = await planInput(tasks, deps)
  return input.state.dayOff ? '' : distribute(input, deps.local)
}

/** `/plan reajustar`: lo mismo, solo si hoy ya se había pedido el plan. */
export async function readjustPlan(tasks: Task[], deps: Deps): Promise<string> {
  const input = await planInput(tasks, deps)
  if (input.state.dayOff) return DAY_OFF
  if (!(await readReference(deps))) return 'Primero usa /plan: hoy no hay un plan que reajustar.'
  return distribute(input, deps.local)
}

/** «a», «a y b» o «a, b, c y 2 más». */
function joined(items: string[]): string {
  const shown = items.slice(0, MAX_NOTICE)
  if (items.length > MAX_NOTICE) return `${shown.join(', ')} y ${items.length - MAX_NOTICE} más`
  const last = shown.pop() ?? ''
  return shown.length > 0 ? `${shown.join(', ')} y ${last}` : last
}

const quoted = (task: Task) => `«${task.fields.title}»`

function changeText({ task, kind, at }: PlanChange): string {
  // Sin hora solo van los que no caben, que no la dicen.
  const time = at === null ? '' : endTime(at)
  const text: Record<PlanChange['kind'], string> = {
    pasa: `pasa a las ${time}`,
    termina: `termina a las ${time}`,
    entra: `entra a las ${time}`,
    entra_en_parte: `entra a las ${time} y no cabe entera`,
    no_cabe: 'no cabe hoy',
    ya_no_cabe: 'ya no cabe hoy',
    ya_no_cabe_entera: 'ya no cabe entera hoy',
  }
  return `${quoted(task)} ${text[kind]}`
}

function noticeText({ late, lost, urgent, changes }: Replan, dayOff: boolean): string {
  const reasons: string[] = []
  if (late.length > 0) reasons.push(`Vas ${durationText(Math.max(...late.map(({ minutes }) => minutes)))} tarde con ${joined(late.map(({ task }) => quoted(task)))}.`)
  if (lost !== null) reasons.push(`Hoy te quedan ${durationText(lost)} menos de enfoque.`)
  if (urgent.length > 0) reasons.push(`Llegó algo urgente: ${joined(urgent.map(quoted))}.`)
  // Sin reparto posible no hay nada que aceptar.
  if (dayOff) return `${reasons.join(' ')} Es día libre: el plan de hoy ya no cuenta.`
  return `${reasons.join(' ')} Si reajusto, ${joined(changes.map(changeText))}. Para aceptarlo: di «reajusta mi día» (o /plan reajustar)`
}

/** El aviso de que conviene reajustar, si hay un motivo nuevo. Se da por avisado al devolverlo. */
export async function planNotice(deps: Deps): Promise<string[]> {
  const reference = await readReference(deps)
  if (!reference) return []
  const tasks = (await deps.store.list('task')).flatMap((record) => taskSchema.safeParse(record).data ?? [])
  const input = await planInput(tasks, deps)
  const found = replan(reference, input)
  if (!found) return []
  await deps.local.set(PLAN_REFERENCE, JSON.stringify(found.ref))
  return [noticeText(found, input.state.dayOff)]
}
