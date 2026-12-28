import { readdir, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { z } from 'zod'
import type { Checker } from '../policy/access.js'
import type { KairoTool, Permission } from './runner.js'

const SEARCH = 'mcp__kairo__buscar'
const MAX_FILES = 5000
const MAX_FILE_BYTES = 1024 * 1024
const MAX_READ_BYTES = 50 * 1024 * 1024
const MAX_RESULTS = 100
const MAX_LINE = 200

const path = z.string().min(1).max(4096)
const searchInput = { texto: z.string().min(1).max(200), carpeta: path.optional() }
const searchSchema = z.strictObject(searchInput)

/** Lo que cada herramienta puede recibir: con cualquier otra forma se niega. */
const fileTools = new Map<string, z.ZodType<{ file_path: string }>>([
  ['Read', z.strictObject({ file_path: path, offset: z.number().optional(), limit: z.number().optional(), pages: z.string().optional() })],
  ['Edit', z.strictObject({ file_path: path, old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() })],
  ['Write', z.strictObject({ file_path: path, content: z.string() })],
])

/** Sin `join`, que resolvería los `..` antes de que se comprueben. */
const inside = (root: string, requested: string) => (isAbsolute(requested) ? requested : `${root}${sep}${requested}`)

type Deps = {
  /** La copia del proyecto. */
  root: string
  check: Checker
  signal: AbortSignal
  /** Sin contenido: la ruta o la herramienta, y el motivo. */
  denied: (target: string, reason: string) => void
}

/** El permiso de cada uso y la herramienta `buscar`. Niega por defecto. */
export function createProjectTools({ root, check, signal, denied }: Deps) {
  const no = (target: string, reason: string): Permission => {
    denied(target, reason)
    return { allow: false, reason }
  }

  function authorize(tool: string, input: unknown): Permission {
    if (signal.aborted) return no(tool, 'El trabajo se detuvo.')
    if (tool === SEARCH) {
      const parsed = searchSchema.safeParse(input)
      if (!parsed.success) return no(tool, 'La entrada no tiene la forma esperada.')
      const { carpeta } = parsed.data
      if (carpeta !== undefined) {
        const checked = check(inside(root, carpeta), 'leer')
        if (!checked.allowed) return no(carpeta, checked.reason)
      }
      return { allow: true, input: parsed.data }
    }
    const schema = fileTools.get(tool)
    if (!schema) return no(tool, 'Esta herramienta no está permitida en Kairo.')
    const parsed = schema.safeParse(input)
    if (!parsed.success) return no(tool, 'La entrada no tiene la forma esperada.')
    const requested = parsed.data.file_path
    const checked = check(inside(root, requested), tool === 'Read' ? 'leer' : 'escribir')
    if (!checked.allowed) return no(requested, checked.reason)
    // Claude abre la ruta real, que es la única que se comprobó.
    return { allow: true, input: { ...parsed.data, file_path: checked.real } }
  }

  /** Los archivos legibles bajo `folder`, sin seguir enlaces. */
  async function* files(folder: string): AsyncGenerator<string> {
    for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
      signal.throwIfAborted()
      const full = join(folder, entry.name)
      const checked = check(full, 'leer')
      if (!checked.allowed) continue
      if (entry.isDirectory()) yield* files(checked.real)
      else if (entry.isFile()) yield checked.real
    }
  }

  async function search(raw: unknown): Promise<string> {
    const { texto, carpeta } = searchSchema.parse(raw)
    const start = check(inside(root, carpeta ?? '.'), 'leer')
    if (!start.allowed) return start.reason
    // Texto literal, sin distinguir mayúsculas: nada de expresiones regulares.
    const wanted = texto.toLowerCase()
    const found: string[] = []
    let seen = 0
    let bytes = 0
    for await (const file of files(start.real)) {
      if (found.length >= MAX_RESULTS || seen >= MAX_FILES || bytes >= MAX_READ_BYTES) {
        found.push('(Búsqueda cortada: acota la carpeta o el texto.)')
        break
      }
      seen += 1
      if (relative(root, file).toLowerCase().includes(wanted)) found.push(file)
      try {
        const { size } = await stat(file)
        if (size > MAX_FILE_BYTES) continue
        bytes += size
        const text = await readFile(file, 'utf8')
        if (text.includes('\u0000')) continue
        for (const [index, line] of text.split('\n').entries()) {
          if (found.length >= MAX_RESULTS) break
          if (line.toLowerCase().includes(wanted)) found.push(`${file}:${index + 1}: ${line.trim().slice(0, MAX_LINE)}`)
        }
      } catch {
        // Ilegible: no sale.
      }
    }
    return found.length > 0 ? found.join('\n') : 'Sin resultados.'
  }

  const buscar: KairoTool = {
    name: 'buscar',
    description:
      'Busca un texto literal (no es expresión regular) en el contenido y en los nombres de archivo del proyecto. Devuelve rutas y líneas.',
    input: searchInput,
    run: search,
  }

  return { authorize, buscar }
}
