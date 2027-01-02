/** Las frases del flujo de trabajo. Aparte de `parseCommand`: si el proyecto no existe, la línea sigue su camino de siempre. */
import { fold } from './text.js'
import { stripWake } from './wake.js'

export type FlowPhrase = 'ver' | 'seguir' | 'dejar'

export type CodeOrder = { project: string; request: string; opus: boolean }

/** La línea sin «Kairo» ni «por favor», con sus mayúsculas, tildes y saltos de línea. */
function awake(line: string) {
  const text = line.normalize('NFC').trim()
  return stripWake({ text, norm: fold(text) })
}

/** «cómo va el trabajo» solo lee y vale como pregunta; las otras dos tienen efectos. */
export function readFlowPhrase(line: string): FlowPhrase | null {
  const text = awake(line.replace(/\s+/g, ' ')).norm
  if (/^[¿ ]*(?:y )?como va el trabajo[ ?.!]*$/.test(text)) return 'ver'
  const order = text.replace(/[ .!]+$/, '')
  if (order === 'sigue con el trabajo') return 'seguir'
  return order === 'deja el trabajo' ? 'dejar' : null
}

/** «en <proyecto>, <pedido>», con coma o dos puntos. Una pregunta no es una orden. */
export function readCodeOrder(line: string): CodeOrder | null {
  const found = /^en\s+([^,:¿?]+)[,:]([\s\S]*)$/i.exec(awake(line).text)
  if (!found) return null
  const project = (found[1] ?? '').replace(/\s+/g, ' ').trim()
  let request = (found[2] ?? '').trim()
  if (request.startsWith('¿') || request.endsWith('?')) return null
  const asked = /(?:^|[\s,]+)con opus[\s.!]*$/i.exec(request)
  if (asked) request = request.slice(0, asked.index).replace(/[\s,]+$/, '')
  return project && request ? { project, request, opus: asked !== null } : null
}
