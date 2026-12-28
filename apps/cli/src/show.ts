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
