/** Las frases de la memoria de Boost IA. Aparte de `parseCommand`: solo las atiende la computadora. */
import { fold } from './text.js'
import { bare, slice, stripWake } from './wake.js'

export type MemoryPhrase = { kind: 'consultar'; topic: string } | { kind: 'guardar'; text: string }

export function readMemoryPhrase(line: string): MemoryPhrase | null {
  const whole = line.normalize('NFC').trim()
  const asked = /^[¿¡\s]*/.exec(whole)?.[0] ?? ''
  const text = whole.slice(asked.length)
  const phrase = stripWake({ text, norm: fold(text) })

  // Guardar tiene efectos: una pregunta no es una orden. El texto va tal como se escribió.
  const save = /^guarda en mi memoria\s*(?:[:,]|$)/.exec(phrase.norm)
  if (save) return asked.includes('¿') ? null : { kind: 'guardar', text: phrase.text.slice(save[0].length).trim() }

  const order = bare(phrase)
  const search = /^(?:que se (?:de|sobre)|busca en mis notas)(?![a-z])[\s,:]*(?=\S)/.exec(order.norm)
  return search ? { kind: 'consultar', topic: slice(order, search[0].length).text } : null
}
