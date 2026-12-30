import { CAPABILITIES, payloadHash, type Approval, type Capability, type Device } from '@kairo/core'
import { closeSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { z } from 'zod'
import { checkPath, type PathOptions } from '../policy/path-guard.js'
import type { LocalState } from '../store/sqlite-store.js'

const KEY = 'vault'
const ACTION = 'vault-escribir'
const MAX_NOTE = 8000
/** Más allá no se agrega: habría que leerla entera para firmarla. */
const MAX_APPEND_BYTES = 1024 * 1024
const MAX_TOTAL = 40_000
const MAX_FILES = 5000

/** La carpeta del vault de este equipo, o `null`. */
export async function readVaultRoot(local: LocalState): Promise<string | null> {
  return (await local.get(KEY)) || null
}

export async function saveVaultRoot(local: LocalState, root: string | null): Promise<void> {
  await local.set(KEY, root ?? '')
}

type Available = { device: Device; claude: boolean; n8n: boolean; vault: string | null }

export function capabilitiesFor(input: Available): Capability[] {
  const has: Record<Capability, boolean> = {
    claude: input.claude,
    n8n: input.n8n,
    // Se sincroniza entre la PC y la Mac; en el teléfono no hay.
    vault: input.device !== 'telefono' && input.vault !== null,
  }
  return CAPABILITIES.filter((each) => has[each])
}

const changeSchema = z.object({
  kind: z.enum(['crear', 'agregar']),
  path: z.string().min(1).max(500),
  content: z
    .string()
    .min(1)
    .max(100_000)
    // Solo texto: ni nulos, ni otros controles, ni medios caracteres.
    .refine((text) => !/(?![\n\r\t])[\p{Cc}\p{Cs}]/u.test(text), 'El contenido no es texto.'),
})

export type NoteChange = z.infer<typeof changeSchema>
export type ApprovalRequest = Pick<Approval, 'action' | 'preview' | 'payloadHash'>

const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()

const isSkippedFolder = (name: string) => name.startsWith('.') || fold(name).includes('plantillas')

const slashed = (path: string) => path.replaceAll('\\', '/')

/** El valor de `proyecto:` en el frontmatter, sin comillas. */
function projectOf(text: string): string | null {
  const block = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text)?.[1]
  const value = /^proyecto[ \t]*:(.*)$/im.exec(block ?? '')?.[1]?.trim()
  return value ? value.replace(/^(["'])(.*)\1$/, '$2') : null
}

/** Como mucho los primeros 64 KiB: una nota enorme no debe llenar la memoria. */
function readHead(path: string): string {
  const file = openSync(path, 'r')
  try {
    const buffer = Buffer.alloc(65_536)
    return buffer.toString('utf8', 0, readSync(file, buffer, 0, buffer.length, 0))
  } finally {
    closeSync(file)
  }
}

export function createVault({ root, sha256, options = {} }: {
  root: string
  /** Recibe texto (la firma) o los bytes de la nota. */
  sha256: (data: string | Uint8Array) => string
  options?: PathOptions
}) {
  /** Los `.md`, sin entrar en ocultas ni plantillas y sin seguir enlaces. */
  async function markdownFiles(): Promise<string[]> {
    const found: string[] = []
    const folders = [root]
    for (let folder = folders.pop(); folder !== undefined && found.length < MAX_FILES; folder = folders.pop()) {
      const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
      for (const entry of entries) {
        const path = join(folder, entry.name)
        if (entry.isDirectory() && !isSkippedFolder(entry.name)) folders.push(path)
        else if (entry.isFile() && !entry.name.startsWith('.') && /\.md$/i.test(entry.name)) found.push(path)
      }
    }
    return found.slice(0, MAX_FILES)
  }

  return {
    /** Solo lectura. El nombre del proyecto solo se compara: nunca forma parte de una ruta. */
    async notesFor(project: string | null): Promise<string> {
      const wanted = project === null ? '' : fold(project)
      const chosen: { rank: number; name: string; text: string }[] = []
      for (const path of await markdownFiles()) {
        const checked = checkPath(path, 'leer', [root], options)
        if (!checked.allowed) continue
        const title = fold(path.slice(dirname(path).length + 1).replace(/\.md$/i, ''))
        try {
          const text = readHead(checked.real)
          let rank: number
          if (title.startsWith('preferencias')) rank = 0
          else if (wanted && title === wanted) rank = 1
          else if (wanted && fold(projectOf(text) ?? '') === wanted) rank = 2
          else continue
          chosen.push({ rank, name: slashed(relative(root, path)).replace(/\p{Cc}/gu, ' '), text })
        } catch {
          // Una nota ilegible no deja sin las demás.
        }
      }
      chosen.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, 'es'))

      const parts: string[] = []
      let size = 0
      for (const { name, text } of chosen) {
        const body = text.length > MAX_NOTE ? `${text.slice(0, MAX_NOTE)}\n[nota recortada]` : text
        const part = `### ${name}\n${body}`
        if (size + part.length > MAX_TOTAL) break
        parts.push(part)
        size += part.length
      }
      const omitted = chosen.length - parts.length
      if (omitted > 0) parts.push(`[se omitieron ${omitted} notas por el tope de tamaño]`)
      return parts.join('\n\n')
    },

    /**
     * No escribe: la escritura es de la tarea 11, que debe volver a comprobar la ruta, la firma y,
     * al agregar, que `sha256Anterior` siga siendo el del archivo.
     */
    async proposeNote(change: NoteChange): Promise<ApprovalRequest> {
      const { kind, path, content } = changeSchema.parse(change)
      const parts = path.split(/[\\/]/)
      // La aprobación sube a la nube y luego se aplica: la ruta es siempre relativa al vault.
      if (/^([\\/]|[a-z]:)/i.test(path) || !/\.md$/i.test(path) || parts.includes('..')) {
        throw new Error('La nota debe ser una ruta .md relativa al vault.')
      }
      const checked = checkPath(join(root, path), 'escribir', [root], options)
      if (!checked.allowed) throw new Error(`No se puede escribir esa nota. ${checked.reason}`)
      const realRoot = checkPath(root, 'leer', [root], options)
      if (!realRoot.allowed) throw new Error('No se puede usar el vault.')
      const route = slashed(relative(realRoot.real, checked.real))
      const folders = route.split('/').slice(0, -1)
      if ([...folders, ...parts.slice(0, -1)].some((each) => each !== '.' && each !== '' && isSkippedFolder(each))) {
        throw new Error('Ahí no se escriben notas.')
      }
      if (route.split('/').at(-1)?.startsWith('.')) throw new Error('Ahí no se escriben notas.')
      if (!statSync(dirname(checked.real), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('La carpeta de la nota no existe.')
      }
      const found = lstatSync(checked.real, { throwIfNoEntry: false })
      if (kind === 'crear' && found) throw new Error('Esa nota ya existe.')
      if (kind === 'agregar' && !found?.isFile()) throw new Error('Esa nota no existe.')
      if (kind === 'agregar' && found && found.size > MAX_APPEND_BYTES) {
        throw new Error('Esa nota es demasiado grande para agregarle texto.')
      }

      // Nunca el contenido que ya había: solo su huella.
      const preview = {
        ruta: route,
        tipo: kind,
        contenido: content,
        // Sobre los bytes: decodificar como texto haría iguales dos archivos distintos.
        ...(kind === 'agregar' ? { sha256Anterior: sha256(readFileSync(checked.real)) } : {}),
      }
      return { action: ACTION, preview, payloadHash: payloadHash(ACTION, preview, sha256) }
    },
  }
}
