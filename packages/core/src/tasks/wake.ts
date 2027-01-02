/** La palabra de activación y el «por favor» del principio, iguales para todas las frases. */

/** Texto original y su versión plegada, con los mismos índices. */
export type Phrase = { text: string; norm: string }

const WAKE = /^(?:(?:oye|hey) )?kairo(?![a-z])[\s,:.]*/
const PLEASE = /^por favor(?![a-z])/
const SEPARATOR = /^[\s,:;.]*/

export const slice = ({ text, norm }: Phrase, start: number, end = text.length): Phrase => ({
  text: text.slice(start, end),
  norm: norm.slice(start, end),
})

export function skip(phrase: Phrase, pattern: RegExp): { rest: Phrase; match: RegExpExecArray } | null {
  const match = pattern.exec(phrase.norm)
  if (!match) return null
  const after = slice(phrase, match[0].length)
  return { rest: slice(after, SEPARATOR.exec(after.norm)?.[0].length ?? 0), match }
}

/** La frase sin «Kairo» ni «por favor» delante. */
export function stripWake(whole: Phrase): Phrase {
  const awake = skip(whole, WAKE)?.rest ?? whole
  return skip(awake, PLEASE)?.rest ?? awake
}

/** La frase sin signos de apertura, puntuación final ni «por favor». */
export function bare(phrase: Phrase): Phrase {
  const start = /^(?:[\s¿¡]|por favor[\s,]+)*/.exec(phrase.norm)?.[0].length ?? 0
  const body = slice(phrase, start)
  return slice(body, 0, body.norm.replace(/(?:[\s.,;:!?]|(?<=[\s,])por favor)+$/, '').length)
}
