import { changesSchema, commandSchema, commitSchema, pushSchema } from '@kairo/agent'
import { stripVTControlCharacters } from 'node:util'

/** Todo lo que no se ve o mueve el texto: controles, formato, espacios raros y rellenos en blanco. */
const UNSEEN = String.raw`(?![\n ])[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]`
const unseen = new RegExp(UNSEEN, 'gu')
/** Barras que, sin doblarlas, se leerían como parte de un escape. Desde el inicio de la racha: si no, es cuadrático. */
const ambiguousSlashes = new RegExp(String.raw`(?<!\\)\\+(?=u\{|${UNSEEN})`, 'gu')

/** Columnas de una línea: menos que el ancho habitual, para que sea Kairo quien parta y no la terminal. */
const WIDTH = 76
const MAX_INDENT = 40

/** Se escapa en vez de quitarse: lo que se aprueba tiene que verse entero. */
export const visible = (text: string) => text.replace(unseen, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`)

/** En una sola línea, para que un texto ajeno no finja otras líneas de la lista. */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return visible(flat.length > max ? `${flat.slice(0, max)}…` : flat)
}

/**
 * Una racha larga de espacios empujaría lo que sigue lejos de la vista.
 * El texto que imite la marca llega con las barras dobladas.
 */
const markSpaces = (text: string) => text.replace(/ {41,}/g, (run) => `\\u{20}×${run.length}`)

export const quoted = (value: unknown) => markSpaces(JSON.stringify(value))

/**
 * Parte lo que no cabe. Cada trozo lleva «↳»: ningún contenido empieza una línea, así que no puede fingirlo.
 * Desde U+1100 se cuentan dos columnas, de más antes que de menos.
 */
export function wrap(line: string): string[] {
  const body = line.replace(/^ +/, '')
  const indent = ' '.repeat(Math.min(line.length - body.length, MAX_INDENT))
  const lines: string[] = []
  let current = ''
  let used = indent.length
  for (const char of visible(body)) {
    const columns = (char.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1
    if (used + columns > WIDTH) {
      lines.push(current)
      current = '↳ '
      used = indent.length + 2
    }
    current += char
    used += columns
  }
  return [...lines, current].map((each) => indent + each)
}

function layout(value: unknown, indent: string): string[] {
  // En los bloques las barras van tal cual, así que se doblan las que imitarían un escape (JSON ya lo hace).
  if (typeof value === 'string' && value.includes('\n')) {
    return value.split('\n').map((line) => `${indent}| ${markSpaces(line.replace(ambiguousSlashes, '$&$&'))}`)
  }
  if (typeof value !== 'object' || value === null) return [`${indent}${quoted(value)}`]
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((item) => ['-', item])
    : Object.entries(value).map(([key, item]) => [`${quoted(key)}:`, item])
  if (entries.length === 0) return [`${indent}${Array.isArray(value) ? '[]' : '{}'}`]
  return entries.flatMap(([label, item]) => {
    const nested = layout(item, `${indent}  `)
    const inline = typeof item === 'string' ? !item.includes('\n') : typeof item !== 'object' || item === null
    return inline ? [`${indent}${label} ${nested[0]?.slice(indent.length + 2)}`] : [`${indent}${label}`, ...nested]
  })
}

/**
 * El contenido completo y sin ambigüedad: los textos van entre comillas y los de varias líneas,
 * con «|» delante de cada una, para que ninguno pueda hacerse pasar por otro campo.
 */
export const render = (value: unknown, indent: string): string[] => layout(value, indent).flatMap(wrap)

/** Una línea de diff: el tabulador y el retorno final se ven como marcas, sin confundirse con texto igual. */
const diffLine = (line: string) =>
  markSpaces(line.replace(ambiguousSlashes, '$&$&'))
    .replace(/[⇥␍]/g, (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`)
    .replace(/\r$/, '␍')
    .replaceAll('\t', '⇥')

/**
 * Un cambio en un proyecto, en orden fijo (jsonb no guarda el de las claves) y con el diff al final.
 * `null` si no tiene exactamente esa forma: entonces se muestra con `render`, que no omite nada.
 */
export function renderChanges(preview: unknown, indent: string): string[] | null {
  const parsed = changesSchema.safeParse(preview)
  if (!parsed.success) return null
  const { proyecto, carpeta, base, avisos, archivos, resumen, diff } = parsed.data
  return indented(indent, [
    `Proyecto: ${quoted(proyecto)}`,
    // Sin comillas, como en /carpetas: en Windows saldrían las barras dobladas.
    `Carpeta: ${visible(carpeta)}`,
    `Base: ${base}`,
    ...warnings(avisos),
    ...named(archivos),
    'Resumen de Claude (lo escribió él; lo que se aplica es el diff):',
    ...block(resumen),
    'Diff completo:',
    ...block(diff.replace(/\n$/, '')),
  ])
}

/** El commit que se hará. Como `renderChanges`: `null` si no tiene esa forma. */
export function renderCommit(preview: unknown, indent: string): string[] | null {
  const parsed = commitSchema.safeParse(preview)
  if (!parsed.success) return null
  const { proyecto, carpeta, rama, base, arbol, autor, confirmador, mensaje, archivos, avisos, diff } = parsed.data
  return indented(indent, [
    `Proyecto: ${quoted(proyecto)}`,
    `Carpeta: ${visible(carpeta)}`,
    `Rama: ${quoted(rama)}`,
    `Base: ${base}`,
    `Árbol: ${arbol}`,
    `Autor: ${quoted(autor)}`,
    `Confirmador: ${quoted(confirmador)}`,
    ...warnings(avisos),
    'Mensaje:',
    ...block(mensaje),
    ...named(archivos),
    'Diff completo:',
    ...block(diff.replace(/\n$/, '')),
  ])
}

/** Lo que se subirá y a dónde. */
export function renderPush(preview: unknown, indent: string): string[] | null {
  const parsed = pushSchema.safeParse(preview)
  if (!parsed.success) return null
  const { proyecto, carpeta, url, rama, commit, remoto, commits, archivos, avisos } = parsed.data
  return indented(indent, [
    `Proyecto: ${quoted(proyecto)}`,
    `Carpeta: ${visible(carpeta)}`,
    // Sin comillas, como la carpeta: ahí es donde hay que mirar.
    `URL: ${visible(url)}`,
    `Rama: ${quoted(rama)}`,
    `Commit: ${commit}`,
    `En el remoto: ${remoto ?? 'la rama no existe todavía'}`,
    ...warnings(avisos),
    `Commits (${commits.length}), el más antiguo primero:`,
    ...commits.map((each) => `  - ${each.hash} ${quoted(each.asunto)}`),
    ...named(archivos),
  ])
}

/** El programa exacto que se lanzará; cada argumento en su línea, para que no se confundan. */
export function renderCommand(preview: unknown, indent: string): string[] | null {
  const parsed = commandSchema.safeParse(preview)
  if (!parsed.success) return null
  const { proyecto, carpeta, programa, argumentos, comando, guiones, avisos } = parsed.data
  return indented(indent, [
    `Proyecto: ${quoted(proyecto)}`,
    `Carpeta: ${visible(carpeta)}`,
    `Comando pedido: ${quoted(comando)}`,
    `Programa: ${visible(programa)}`,
    `Argumentos (${argumentos.length}):`,
    ...argumentos.map((each) => `  - ${quoted(each)}`),
    ...(guiones.length > 0 ? ['Guiones que npm pasa a una consola:'] : []),
    ...guiones.flatMap((each) => [`  ${quoted(each.nombre)}`, ...block(each.texto)]),
    ...warnings(avisos),
  ])
}

const SUMMARY_COMMAND = 200

/**
 * Lo que acompaña a la pregunta: con cientos de argumentos, el programa y el comienzo ya no se ven.
 * Vacío si el contenido no tiene la forma de un comando (entonces se mostró entero con `render`).
 */
export function renderCommandSummary(preview: unknown, indent: string): string[] {
  const parsed = commandSchema.safeParse(preview)
  if (!parsed.success) return []
  const { proyecto, programa, argumentos, comando, guiones } = parsed.data
  // Por caracteres: no parte un par sustituto.
  const chars = Array.from(comando)
  const cut = chars.length > SUMMARY_COMMAND ? '…' : ''
  const count = (total: number, one: string, many: string) => `${total} ${total === 1 ? one : many}`
  return indented(indent, [
    'En resumen:',
    `Proyecto: ${quoted(proyecto)}`,
    `Comando: ${quoted(chars.slice(0, SUMMARY_COMMAND).join(''))}${cut}`,
    `Programa: ${visible(programa)}`,
    `Tiene ${count(chars.length, 'carácter', 'caracteres')}, ${count(argumentos.length, 'argumento', 'argumentos')} y ${count(guiones.length, 'guion', 'guiones')}: revísalos arriba.`,
  ])
}

const OUTPUT_LINES = 200
const OUTPUT_LINE = 2000

/** La salida guardada: sin color ni controles, y cada línea con «|» para que no finja texto de Kairo. */
export function renderOutput(log: string): string[] {
  const end = log.indexOf('\n\n')
  const header = (end === -1 ? log : log.slice(0, end)).split('\n')
  const body = end === -1 ? '' : log.slice(end + 2)
  // Un retorno suelto (barras de progreso) también es línea nueva.
  const lines = body.split(/\r\n|\r|\n/)
  if (lines.at(-1) === '') lines.pop()
  const shown = lines.slice(-OUTPUT_LINES).map((line) => {
    // Primero se recorta: los códigos ANSI se quitan solo de lo que se va a ver.
    const plain = stripVTControlCharacters(line.slice(0, OUTPUT_LINE))
    const short = line.length > OUTPUT_LINE ? `${plain}…` : plain
    return `  | ${markSpaces(short.replaceAll('\t', '  ').replace(ambiguousSlashes, '$&$&'))}`
  })
  const title =
    lines.length === 0
      ? 'El comando no escribió nada.'
      : lines.length > shown.length
        ? `Salida (las últimas ${shown.length} de ${lines.length} líneas):`
        : 'Salida:'
  return [...header, title, ...shown].flatMap(wrap)
}

const indented = (indent: string, lines: string[]) => lines.flatMap((line) => wrap(`${indent}${line}`))
const block = (text: string) => text.split('\n').map((each) => `  | ${diffLine(each)}`)
const warnings = (list: string[]) => (list.length > 0 ? ['Avisos:', ...list.map((each) => `  - ${quoted(each)}`)] : [])
const named = (files: string[]) => [`Archivos (${files.length}):`, ...files.map((each) => `  - ${quoted(each)}`)]

type FileTotal = { header: string; before?: string; after?: string; added: number; removed: number; hunks: number }

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

/** El nombre de una línea `---` o `+++`; git añade un tabulador si lleva espacios. */
const headerName = (line: string) => {
  const name = line.slice(4).replace(/\t$/, '')
  return name === '/dev/null' ? undefined : name.replace(/^("?)[ab]\//, '$1')
}

function fileName({ header, before, after }: FileTotal): string {
  if (before && after && before !== after) return `${before} → ${after}`
  const named = after ?? before
  if (named) return named
  // Un archivo vacío no trae `---`: queda la cabecera, con el mismo nombre dos veces.
  const half = (header.length - 1) / 2
  const first = header.slice(2, half)
  return first === header.slice(half + 3) ? first : header
}

/** Las líneas de cada archivo, contadas en el propio diff según el tamaño que declara cada bloque. */
function totals(lines: string[]): FileTotal[] {
  const files: FileTotal[] = []
  let left = 0
  let right = 0
  const open = (header: string) => void files.push({ header, added: 0, removed: 0, hunks: 0 })
  for (const line of lines) {
    const file = files.at(-1)
    if (file && (left > 0 || right > 0)) {
      if (line.startsWith('+')) {
        file.added += 1
        right -= 1
      } else if (line.startsWith('-')) {
        file.removed += 1
        left -= 1
      } else if (!line.startsWith('\\')) {
        left -= 1
        right -= 1
      }
      continue
    }
    const hunk = HUNK.exec(line)
    if (line.startsWith('diff --git ')) open(line.slice('diff --git '.length))
    else if (line.startsWith('--- ')) {
      // git también aplica parches sin cabecera `diff --git`: no deben quedar sin contar.
      if (!file || file.hunks > 0) open('')
      const current = files.at(-1)
      if (current) current.before = headerName(line)
    } else if (file && line.startsWith('+++ ')) file.after = headerName(line)
    else if (file && hunk) {
      file.hunks += 1
      left = Number(hunk[1] ?? 1)
      right = Number(hunk[2] ?? 1)
    }
  }
  return files
}

/** El resumen que acompaña a la pregunta, sacado del diff y no de lo que la vista previa declara. */
export function renderTotals(preview: unknown, indent: string): string[] {
  const changes = changesSchema.safeParse(preview)
  const parsed = changes.success ? changes : commitSchema.safeParse(preview)
  if (!parsed.success) return []
  const lines = parsed.data.diff.replace(/\n$/, '').split('\n')
  const files = totals(lines)
  const sum = (pick: (file: FileTotal) => number) => files.reduce((all, file) => all + pick(file), 0)
  return [
    `En el diff: ${files.length === 1 ? '1 archivo' : `${files.length} archivos`}, +${sum((f) => f.added)} −${sum((f) => f.removed)}, ${lines.length} líneas`,
    ...files.map((file) => `  +${file.added} −${file.removed}  ${quoted(fileName(file))}`),
  ].flatMap((line) => wrap(`${indent}${line}`))
}
