import { durationText, repeatLabel, type Task } from '@kairo/core'

export function describeTask({ fields }: Task): string {
  const due = fields.dueOn ? ` · ${fields.dueOn}${fields.dueTime ? ` ${fields.dueTime}` : ''}` : ''
  const early = fields.remindBefore && fields.dueTime ? ` · avisa ${fields.remindBefore} min antes` : ''
  const again = fields.repeat ? ` · se repite ${repeatLabel(fields.repeat)}` : ''
  const who = fields.assignee === 'cualquiera' ? '' : ` · ${fields.assignee}`
  const length = fields.estimateMinutes ? ` · ~${durationText(fields.estimateMinutes)}` : ''
  return `${fields.title}${due}${early}${again}${length}${who}`
}

/** Un tiempo medido, en minutos enteros. */
export const elapsedText = (ms: number): string =>
  ms < 60_000 ? 'menos de 1 min' : durationText(Math.floor(ms / 60_000))
