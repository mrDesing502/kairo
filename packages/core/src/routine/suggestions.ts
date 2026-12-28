import { z } from 'zod'
import { recordSchema } from '../focus/record.js'
import { createRecord, editRecord, type Rec } from '../record/record.js'
import { MIN_STAMP, type Clock, type Stamp } from '../record/stamp.js'
import { TASK_DEFAULTS, taskSchema, type Task, type TaskFields } from '../tasks/task.js'

export type SuggestionStatus = 'nueva' | 'aceptada' | 'descartada'

/** `status` no se escribe al crearla: así volver a leer el origen en otro equipo no revive una descartada. */
export type SuggestionFields = {
  title: string
  project: string | null
  source: TaskFields['source']
  ref: string
  status?: SuggestionStatus
}
export type Suggestion = Rec<SuggestionFields>

export const suggestionSchema: z.ZodType<Suggestion> = recordSchema(
  'suggestion',
  z.looseObject({
    title: z.string().trim().min(1).max(200),
    project: z.string().nullable(),
    source: z.enum(['voz', 'texto', 'correo', 'calendario', 'proyecto']),
    ref: z.string().min(1),
    status: z.enum(['nueva', 'aceptada', 'descartada']).optional(),
  }),
)

export const statusOf = (suggestion: Suggestion): SuggestionStatus => suggestion.fields.status ?? 'nueva'

/** El mismo origen y referencia dan el mismo id en todos los equipos. */
export const suggestionId = (source: string, ref: string, sha256: (text: string) => string): string =>
  `sug:${sha256(JSON.stringify([source, ref]))}`

const MAX_TITLE = 200
const CHECKBOX = /^\s*[-*+][ \t]+\[ \][ \t]+(.+)$/
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/

/** Las líneas que no están dentro de un bloque de código. */
function outsideCode(markdown: string): string[] {
  let fence: string | null = null
  return markdown.split(/\r?\n/).filter((line) => {
    const [, marks, rest = ''] = FENCE.exec(line) ?? []
    if (fence !== null) {
      // Cierra el mismo signo, al menos igual de largo y sin nada detrás.
      if (marks?.startsWith(fence) && rest.trim() === '') fence = null
      return false
    }
    if (marks === undefined || (marks.startsWith('`') && rest.includes('`'))) return true
    fence = marks
    return false
  })
}

/** Sin el formato básico de Markdown; el código en línea se deja tal cual. */
function plain(text: string): string {
  const code: string[] = []
  return (
    text
      // Fuera controles y sustitutos sueltos, que no se pueden guardar y que aquí marcan el código apartado.
      .replace(/[\p{Cc}\p{Surrogate}]/gu, ' ')
      .replace(/`+([^`]*)`+/g, (_match, inner: string) => `\u0001${code.push(inner) - 1}\u0001`)
      .replace(/!?\[([^\]]*)\]\([^()]*(?:\([^()]*\)[^()]*)?\)/g, '$1')
      .replace(/(\*\*|__|~~)(?=\S)(.*?\S)\1/g, '$2')
      .replace(/(?<![\p{L}\p{N}*])\*(?=\S)(.*?\S)\*(?![\p{L}\p{N}*])/gu, '$1')
      .replace(/(?<![\p{L}\p{N}_])_(?=\S)(.*?\S)_(?![\p{L}\p{N}_])/gu, '$1')
      .split('\u0001')
      .map((part, index) => (index % 2 === 1 ? (code[Number(part)] ?? '') : part))
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

/** Hasta 200 unidades, sin partir un carácter que ocupe dos. */
function clip(text: string): string {
  let clipped = ''
  for (const char of text) {
    if (clipped.length + char.length > MAX_TITLE) break
    clipped += char
  }
  return clipped.trim()
}

type Source = { sha256: (text: string) => string; clock: Clock; createdAt: string }

/** Las casillas sin marcar de un plan. Solo lee el texto. */
export function readPlanSuggestions(markdown: string, project: string, { sha256, clock, createdAt }: Source): Suggestion[] {
  const titles = outsideCode(markdown).flatMap((line) => clip(plain(CHECKBOX.exec(line)?.[1] ?? '')) || [])
  return [...new Set(titles)].map((title) =>
    suggestionSchema.parse(
      createRecord(
        'suggestion',
        suggestionId(`plan:${project}`, title, sha256),
        { title, project, source: 'proyecto', ref: title },
        clock,
        createdAt,
      ),
    ),
  )
}

/**
 * La tarea sale igual en cualquier equipo: lo que viene de la sugerencia copia su sello y lo fijo lleva el
 * mínimo. Así aceptarla tarde y sin conexión no reabre una que otro equipo ya completó.
 */
export function acceptSuggestion(suggestion: Suggestion, clock: Clock): { suggestion: Suggestion; task: Task } {
  const { title, project, source } = suggestion.fields
  const copied: Record<string, unknown> = { title, project, source }
  const stamps = suggestion.stamps as Record<string, Stamp>
  const fields = { ...TASK_DEFAULTS, ...copied }
  const task = taskSchema.parse({
    kind: 'task',
    id: `task:${suggestion.id}`,
    createdAt: suggestion.createdAt,
    fields,
    stamps: Object.fromEntries(
      Object.keys(fields).map((key) => [key, (Object.hasOwn(copied, key) ? stamps[key] : undefined) ?? MIN_STAMP]),
    ),
  })
  return { suggestion: editRecord(suggestion, { status: 'aceptada' }, clock), task }
}

export const dismissSuggestion = (suggestion: Suggestion, clock: Clock): Suggestion =>
  editRecord(suggestion, { status: 'descartada' }, clock)
