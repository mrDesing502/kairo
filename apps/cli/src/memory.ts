import {
  answerFromNotes,
  atlasRunning,
  captureTarget,
  cleanText,
  looksSecret,
  noteTitle,
  readNotes,
  saveCapture,
  searchNotes,
  type CaptureTarget,
  type Note,
  type runClaude,
} from '@kairo/agent'
import { wallClock, type Device, type MemoryPhrase } from '@kairo/core'

/** El servidor corta en 20 000 y admite 64 KB de cuerpo: aquí se rechaza mucho antes. */
const MAX_TEXT = 5_000

export type MemoryDeps = { fetch: typeof fetch; run: typeof runClaude | null }

export type MemoryQuestion = { kind: 'memoria-guardar'; text: string; target: CaptureTarget }

type Reply = { text: string; ask?: MemoryQuestion }

type Deps = {
  memory: MemoryDeps | null
  device: Device
  /** Con `--ahora` no se sale a la red. */
  simulated: boolean
  announce?: (text: string) => void
  /** El ejecutor de este equipo está con una orden: Claude, uno a la vez. */
  busy: () => boolean
}

const CLOSED = 'Abre Boost IA Atlas y vuelve a preguntar.'
const NOT_SAVED = 'No guardé nada.'

const title = (note: Note) => `  - ${cleanText(noteTitle(note))} (${cleanText(note.vault)})`

function dated(generated: string): string {
  const at = new Date(generated)
  if (Number.isNaN(at.getTime())) return 'Datos de Boost IA sin fecha.'
  const { date, time } = wallClock(at)
  return `Datos de Boost IA del ${date} a las ${time}.`
}

export function createMemoryCommands({ memory, device, simulated, announce, busy }: Deps) {
  /** Por qué aquí no hay memoria; `null` si se puede. */
  function unavailable(): string | null {
    if (device === 'telefono') return 'La memoria de Boost IA está en la computadora: pídelo allí.'
    if (simulated || !memory) return 'Con --ahora no consulto la red.'
    return null
  }

  async function search(topic: string, { fetch: fetcher, run }: MemoryDeps): Promise<string> {
    if (!(await atlasRunning(fetcher))) return CLOSED
    announce?.('Buscando en tus notas…')
    const data = await readNotes(fetcher).catch(() => null)
    if (!data) return 'No pude leer los datos de Boost IA Atlas.'
    const footer = [
      ...(data.partial ? ['Aviso: no pude leer el contenido de algunas notas.'] : []),
      dated(data.generated),
    ]
    const found = searchNotes(data.notes, topic)
    if (found.length === 0) return [`No encontré notas sobre «${topic}».`, ...footer].join('\n')
    const listed = (warning: string) => [warning, 'Notas que coinciden:', ...found.map(title), ...footer].join('\n')
    if (!run) return listed('Aquí no puedo preguntar a Claude.')
    if (busy()) return listed('Este equipo está ejecutando una orden: no pregunto a Claude.')
    announce?.('Preguntando a Claude…')
    const answer = await answerFromNotes(topic, found, run)
    if (!answer.ok) return listed('Claude no pudo responder.')
    const used = answer.used.length > 0 ? ['Notas usadas:', ...answer.used.map(title)] : ['Claude no señaló ninguna nota.']
    return [...answer.lines, ...used, ...footer].join('\n')
  }

  async function propose(said: string, { fetch: fetcher }: MemoryDeps): Promise<Reply> {
    // Lo que se muestra es exactamente lo que se envía.
    const text = said.replace(/(?!\u200d)[\p{Cc}\p{Cf}]/gu, ' ').trim()
    if (text.length < 2) return { text: 'Escribe qué guardar: guarda en mi memoria: <texto>' }
    if (text.length > MAX_TEXT) return { text: `Admito hasta ${MAX_TEXT} caracteres y van ${text.length}. ${NOT_SAVED}` }
    if (looksSecret(text)) return { text: `Parece que lleva una contraseña, clave o token. ${NOT_SAVED}` }
    const target = (await atlasRunning(fetcher)) ? await captureTarget(fetcher) : null
    if (!target) return { text: `${CLOSED} ${NOT_SAVED}` }
    if (target.destino === null) return { text: `Boost IA no tiene dónde guardarlo. ${NOT_SAVED}` }
    return {
      text: ['Voy a guardar:', text, `En: ${cleanText(target.destino)}`, '¿Lo guardo? (sí/no)'].join('\n'),
      ask: { kind: 'memoria-guardar', text, target },
    }
  }

  async function save({ text, target }: MemoryQuestion, { fetch: fetcher }: MemoryDeps): Promise<string> {
    const current = (await atlasRunning(fetcher)) ? await captureTarget(fetcher) : null
    if (!current) return `${CLOSED} ${NOT_SAVED}`
    if (current.modo !== target.modo || current.destino !== target.destino) {
      const now = current.destino === null ? 'ninguno' : cleanText(current.destino)
      return `El destino cambió (ahora: ${now}). ${NOT_SAVED} Vuelve a pedirlo.`
    }
    const saved = await saveCapture(fetcher, text)
    if (saved.ok === 'incierto') return 'No sé si se guardó: revisa la Bandeja antes de repetirlo. No lo reintento.'
    if (!saved.ok) return `No se guardó: ${cleanText(saved.error)}`
    const place = [saved.vault, saved.rel].flatMap((part) => (part ? cleanText(part, 300) : [])).join(' / ')
    const where = place || cleanText(target.destino ?? '')
    return saved.duplicada ? `Ya estaba guardado: ${where}` : `Guardado en ${where}`
  }

  return {
    async say(phrase: MemoryPhrase): Promise<Reply> {
      const why = unavailable()
      if (why || !memory) return { text: phrase.kind === 'guardar' ? `${why} ${NOT_SAVED}` : (why ?? '') }
      return phrase.kind === 'consultar' ? { text: await search(phrase.topic, memory) } : propose(phrase.text, memory)
    },

    /** `null` si la línea no es un sí ni un no: no se guarda y es una orden nueva. */
    async answer(pending: MemoryQuestion, line: string): Promise<Reply | null> {
      if (/^(n|no)[.!]?$/i.test(line)) return { text: 'No lo guardé.' }
      // Solo «sí» guarda; la «s» suelta vuelve a preguntar.
      if (/^s$/i.test(line)) return { text: 'Para guardarlo escribe «sí»; con «no» lo descarto.', ask: pending }
      if (!/^(sí|si)[.!]?$/i.test(line.normalize('NFC')) || !memory) return null
      return { text: await save(pending, memory) }
    },
  }
}
