import { repeatLabel, type Task } from '@kairo/core'

export function describeTask({ fields }: Task): string {
  const due = fields.dueOn ? ` · ${fields.dueOn}${fields.dueTime ? ` ${fields.dueTime}` : ''}` : ''
  const early = fields.remindBefore && fields.dueTime ? ` · avisa ${fields.remindBefore} min antes` : ''
  const again = fields.repeat ? ` · se repite ${repeatLabel(fields.repeat)}` : ''
  const who = fields.assignee === 'cualquiera' ? '' : ` · ${fields.assignee}`
  return `${fields.title}${due}${early}${again}${who}`
}
