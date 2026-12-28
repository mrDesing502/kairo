import type { Task } from '@kairo/core'

export function describeTask({ fields }: Task): string {
  const due = fields.dueOn ? ` · ${fields.dueOn}${fields.dueTime ? ` ${fields.dueTime}` : ''}` : ''
  const who = fields.assignee === 'cualquiera' ? '' : ` · ${fields.assignee}`
  return `${fields.title}${due}${who}`
}
