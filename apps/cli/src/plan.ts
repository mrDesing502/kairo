import {
  durationText,
  planDay,
  taskLogSchema,
  wallClock,
  type DayPlan,
  type Device,
  type PlanBasis,
  type PlanLeftover,
  type PlanPiece,
  type Store,
  type Task,
} from '@kairo/core'
import { loadDays } from './days.js'

const MAX_LEFTOVER = 10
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

/** `/plan`: se calcula al pedirlo, con lo que haya en ese momento; no guarda nada. */
export async function showPlan(tasks: Task[], deps: { store: Store; device: Device; now: () => Date }): Promise<string> {
  const now = deps.now()
  const { state, blocks } = (await loadDays(deps.store)).day(wallClock(now).date)
  if (state.dayOff) return 'Hoy es día libre: no reparto tareas.'
  const logs = (await deps.store.list('task_log')).flatMap((record) => taskLogSchema.safeParse(record).data ?? [])
  const plan = planDay({ now, tasks, device: deps.device, blocks, state, logs })
  if (plan.pieces.length === 0 && plan.leftover.length === 0) return 'No hay tareas para repartir hoy.'
  return planText(plan)
}
