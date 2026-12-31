import type { Task } from '@kairo/core'

export function describeTask({ fields }: Task): string {
  const due = fields.dueOn ? ` · ${fields.dueOn}${fields.dueTime ? ` ${fields.dueTime}` : ''}` : ''
  const early = fields.remindBefore && fields.dueTime ? ` · avisa ${fields.remindBefore} min antes` : ''
  const who = fields.assignee === 'cualquiera' ? '' : ` · ${fields.assignee}`
  return `${fields.title}${due}${early}${who}`
}
