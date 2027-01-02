/** El servidor local de Boost IA Atlas; todo lo que devuelve se valida. */
import { z } from 'zod'
import { getText, readText } from '../morning/net.js'
import type { Note } from './search.js'

/** `localhost` y no 127.0.0.1: en Windows, Boost IA puede escuchar solo en ::1. */
export const ATLAS_URL = 'http://localhost:5190'

const TIMEOUT_MS = 10_000
/** Guardar puede pasar por `memoria capturar`, que Boost IA espera hasta 60 s. */
const SAVE_TIMEOUT_MS = 70_000
const MAX_DATA_BYTES = 20_000_000
/** Tope de todo el contenido que se carga para buscar. */
const MAX_CONTENT_CHARS = 40_000_000
const MAX_VAULTS = 20
const BATCH = 8

// Van dentro de la ruta pedida: sin barras, puntos ni «%».
const segment = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,79}$/i)

const stateSchema = z.object({ atlas: z.literal(true) })
const atlasSchema = z.object({
  generado: z.string(),
  vaults: z.array(z.object({ nombre: z.string(), slug: segment })).max(MAX_VAULTS),
})
const vaultSchema = z.object({ notas: z.array(z.unknown()) })
const noteSchema = z.object({
  id: segment,
  v: z.string(),
  t: z.string(),
  f: z.string(),
  tg: z.array(z.string()),
  h: z.array(z.object({ n: z.number(), t: z.string() })),
  ex: z.string(),
  m: z.string(),
  c: segment,
})
const contentSchema = z.record(z.string(), z.unknown())
const targetSchema = z.object({ modo: z.string().min(1).max(40), destino: z.string().min(1).max(300).nullable() })
const savedSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), vault: z.string().optional(), rel: z.string().optional(), duplicada: z.boolean().optional() }),
  z.object({ ok: z.literal(false), error: z.string() }),
])

export type CaptureTarget = z.infer<typeof targetSchema>
/** `incierto`: no se sabe si llegó a guardarse. */
export type SaveResult = z.infer<typeof savedSchema> | { ok: 'incierto' }

async function get<T>(fetcher: typeof fetch, path: string, schema: z.ZodType<T>, maxBytes?: number): Promise<T> {
  return schema.parse(JSON.parse(await getText(fetcher, `${ATLAS_URL}${path}`, TIMEOUT_MS, maxBytes)))
}

/** `false` si está cerrado o en el puerto responde otra cosa. */
export async function atlasRunning(fetcher: typeof fetch): Promise<boolean> {
  return get(fetcher, '/__atlas/estado', stateSchema).then(
    () => true,
    () => false,
  )
}

/** Todas las notas publicadas, con su contenido. `partial`: faltó el de alguna. Lanza si no se puede. */
export async function readNotes(fetcher: typeof fetch): Promise<{ generated: string; notes: Note[]; partial: boolean }> {
  const atlas = await get(fetcher, '/datos/atlas.json', atlasSchema, MAX_DATA_BYTES)
  const vaults = await Promise.all(
    atlas.vaults.map(({ slug }) => get(fetcher, `/datos/vault/${slug}.json`, vaultSchema, MAX_DATA_BYTES)),
  )
  // Una nota mal formada no tira las demás.
  const listed = vaults.flatMap(({ notas }) => notas.flatMap((note) => noteSchema.safeParse(note).data ?? []))

  const blocks = [...new Set(listed.map(({ c }) => c))]
  const contents = new Map<string, Record<string, unknown>>()
  let loaded = 0
  for (let from = 0; from < blocks.length && loaded < MAX_CONTENT_CHARS; from += BATCH) {
    await Promise.all(
      blocks.slice(from, from + BATCH).map(async (block) => {
        const content = await get(fetcher, `/datos/contenido/${block}.json`, contentSchema, MAX_DATA_BYTES).catch(() => null)
        if (!content) return
        contents.set(block, content)
        for (const text of Object.values(content)) loaded += typeof text === 'string' ? text.length : 0
      }),
    )
  }

  let partial = false
  const notes = listed.map((note): Note => {
    const content = contents.get(note.c)?.[note.id]
    partial ||= typeof content !== 'string'
    return {
      id: note.id,
      vault: note.v,
      title: note.t,
      folder: note.f,
      tags: note.tg,
      headings: note.h,
      modified: note.m,
      text: (typeof content === 'string' ? content : note.ex).replace(/\(atlas:[0-9a-f]+\)/g, ''),
    }
  })
  return { generated: atlas.generado, notes, partial }
}

/** Dónde quedaría una captura. No guarda nada. */
export async function captureTarget(fetcher: typeof fetch): Promise<CaptureTarget | null> {
  return get(fetcher, '/__atlas/capturar', targetSchema).catch(() => null)
}

/** Un solo intento: repetirlo podría guardar dos veces. */
export async function saveCapture(fetcher: typeof fetch, text: string): Promise<SaveResult> {
  try {
    const response = await fetcher(`${ATLAS_URL}/__atlas/capturar`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texto: text }),
      signal: AbortSignal.timeout(SAVE_TIMEOUT_MS),
    })
    if (!response.body) return { ok: 'incierto' }
    // Con un 400 el motivo viene en el cuerpo.
    const saved = savedSchema.parse(JSON.parse(await readText(response.body)))
    return saved.ok && !response.ok ? { ok: 'incierto' } : saved
  } catch {
    return { ok: 'incierto' }
  }
}
