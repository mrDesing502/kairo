/** Búsqueda propia y determinista sobre las notas: título > encabezados > etiquetas > contenido. */
export type Note = {
  id: string
  vault: string
  title: string
  folder: string
  tags: string[]
  headings: { n: number; t: string }[]
  modified: string
  text: string
}

export const MAX_NOTES = 8

const EMPTY_WORDS = new Set(
  'al como con cual cuando de del donde el en es esa ese esta este hay la las le lo los me mi mis nota notas para pero por que quien se sin sobre su sus te tengo tu un una ya'.split(' '),
)

/** Sin tildes ni mayúsculas. */
export const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

const words = (text: string) => plain(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean)

export const terms = (query: string) => [...new Set(words(query).filter((word) => word.length > 1 && !EMPTY_WORDS.has(word)))]

const matches = (word: string, term: string) =>
  word === term || (term.length >= 4 && word.startsWith(term)) || term === `${word}s` || term === `${word}es`

/** El primer encabezado suele leerse mejor que el nombre del archivo, salvo en las plantillas. */
export function noteTitle({ title, headings }: Note): string {
  const first = headings.find(({ n }) => n === 1)?.t
  return first && !first.includes('{{') ? first : title
}

export function searchNotes(notes: Note[], query: string): Note[] {
  const wanted = terms(query)
  return notes
    .map((note) => {
      const fields: [number, string[]][] = [
        [8, words(`${note.title} ${noteTitle(note)}`)],
        [4, words(note.headings.map(({ t }) => t).join(' '))],
        [2, words(note.tags.join(' '))],
        [1, words(note.text)],
      ]
      let score = 0
      for (const term of wanted) {
        for (const [weight, found] of fields) if (found.some((word) => matches(word, term))) score += weight
      }
      return { note, score }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || b.note.modified.localeCompare(a.note.modified) || a.note.id.localeCompare(b.note.id))
    .slice(0, MAX_NOTES)
    .map(({ note }) => note)
}
