import { createTask, type Clock, type Store } from '@kairo/core'
import { interpret } from './interpret'

export type AddResult = { status: 'guardada' } | { status: 'ignorada' } | { status: 'error'; message: string }

type Options = { store: Store; clock: Clock; newId: () => string; now: () => Date }

/** Guarda en el teléfono, sin esperar a la red. Mientras guarda, otro toque no hace nada. */
export function createAdder({ store, clock, newId, now }: Options) {
  let busy = false
  return async (text: string, literal: boolean): Promise<AddResult> => {
    if (busy) return { status: 'ignorada' }
    const moment = now()
    const reading = interpret(text, moment, literal)
    if (!reading) return { status: 'ignorada' }
    if (!reading.ok) return { status: 'error', message: reading.message }
    busy = true
    try {
      const task = createTask(reading.draft, { id: newId(), createdAt: moment.toISOString(), clock })
      await store.saveLocal(task)
      return { status: 'guardada' }
    } catch {
      return { status: 'error', message: 'No pude guardar. Tu texto sigue aquí.' }
    } finally {
      busy = false
    }
  }
}
