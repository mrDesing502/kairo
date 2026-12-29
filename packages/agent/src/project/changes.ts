import { lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { Checker } from '../policy/access.js'
import { GitError, type Git } from './git.js'
import { Refused, refuse } from './refused.js'

export const APPLY_ACTION = 'aplicar-cambios'

/** La base admite 524 288 bytes de jsonb como texto, que añade espacios: se deja margen. */
export const MAX_PREVIEW_BYTES = 512_000
const MAX_DIFF_BYTES = 4 * 1024 * 1024

export const changesSchema = z.strictObject({
  proyecto: z.string().min(1).max(300),
  carpeta: z.string().min(1).max(4096),
  base: z.string().regex(/^[0-9a-f]{40,64}$/),
  archivos: z.array(z.string()).max(2000),
  resumen: z.string().max(8000),
  avisos: z.array(z.string()).max(20),
  diff: z.string().min(1),
})

export type Changes = z.infer<typeof changesSchema>

export const previewTooBig = (preview: unknown) => Buffer.byteLength(JSON.stringify(preview)) > MAX_PREVIEW_BYTES

export const TOO_BIG = 'El cambio es demasiado grande para aprobarlo (más de 512 KB). Pide algo más pequeño.'

const decode = (bytes: Uint8Array) => {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    if (!text.includes('\u0000') || bytes.length === 0) return text
  } catch {
    // Se rechaza abajo.
  }
  return refuse('El cambio incluye algo que no es texto UTF-8 (o es binario): no lo puedo mostrar entero.')
}

export const nulList = (bytes: Buffer) => bytes.toString('utf8').split('\u0000').filter(Boolean)

const REGULAR = ['100644', '100755']

function checkModes(before: string, after: string) {
  const modes = [before, after]
  if (modes.includes('120000')) refuse('El cambio toca un enlace simbólico: no se aplica.')
  if (modes.includes('160000')) refuse('El cambio toca un submódulo: no se aplica.')
  const created = before === '000000' && after === '100644'
  const deleted = after === '000000' && REGULAR.includes(before)
  if (!created && !deleted && !(before === after && REGULAR.includes(before))) {
    refuse('El cambio modifica los permisos de un archivo: no se aplica.')
  }
}

/** Ningún archivo tocado puede pasar por un filtro de git. */
export async function rejectFiltered(git: Git, dir: string, files: string[], signal: AbortSignal): Promise<void> {
  // Por la entrada: cientos de rutas no caben en la línea de órdenes de Windows.
  const input = files.map((file) => `${file}\u0000`).join('')
  const attributes = nulList(await git(dir, ['check-attr', '-z', '--stdin', 'filter'], { signal, input }))
  if (attributes.some((value, index) => index % 3 === 2 && value !== 'unspecified' && value !== 'unset')) {
    refuse('El cambio toca archivos con un filtro de git (por ejemplo LFS): todavía no se admite.')
  }
}

/** Lo que Claude cambió en la copia, como un diff contra `base`. `null` si no cambió nada. */
export async function collectChanges(git: Git, copy: string, base: string, signal: AbortSignal) {
  const run = (args: string[]) => git(copy, args, { signal })
  const ignored = nulList(await run(['ls-files', '--others', '--ignored', '--exclude-standard', '-z']))
  await run(['add', '-A'])
  const tree = (await run(['write-tree'])).toString('utf8').trim()
  return { ...(await treeChanges(git, copy, base, tree, signal)), ignored }
}

/**
 * El diff de `base` a `tree`, con las mismas negativas para Claude y para un commit.
 * Entre árboles y no desde el índice: lo que se muestra es exactamente lo que ese árbol tiene.
 */
export async function treeChanges(git: Git, dir: string, base: string, tree: string, signal: AbortSignal) {
  const run = (args: string[], maxBytes?: number) => git(dir, args, { signal, maxBytes })
  const diff = (extra: string[], maxBytes?: number) =>
    run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=none', ...extra, base, tree, '--'], maxBytes)

  const raw = nulList(await diff(['--raw', '-z']))
  const files: string[] = []
  for (let index = 0; index < raw.length; index += 2) {
    const [before = '', after = ''] = (raw[index] ?? '').slice(1).split(' ')
    checkModes(before, after)
    files.push(raw[index + 1] ?? '')
  }
  if (files.length === 0) return { files, patch: null }
  if (files.length > 2000) refuse(TOO_BIG)
  if (nulList(await diff(['--numstat', '-z'])).some((line) => line.startsWith('-\t'))) {
    refuse('El cambio incluye un archivo binario: no lo puedo mostrar, así que no se aplica.')
  }
  await rejectFiltered(git, dir, files, signal)
  try {
    const patch = await diff(['--full-index', '-U3', '--src-prefix=a/', '--dst-prefix=b/', '--no-relative'], MAX_DIFF_BYTES)
    return { files, patch: decode(patch) }
  } catch (error) {
    if (error instanceof GitError && error.reason === 'salida') refuse(TOO_BIG)
    throw error
  }
}

const INVALID = 'El diff no es válido: no se aplica nada.'
const fold = (path: string) => (process.platform === 'linux' ? path : path.normalize('NFC').toLowerCase())

/** Cada ruta, comprobada para escribir en el proyecto. */
export function checkFiles(project: string, files: string[], check: Checker): void {
  for (const file of files) {
    // Antes de unir: `join` resolvería los `..` y los escondería.
    if (file.split(/[\\/]/).some((part) => part === '..' || part === '' || part === '.')) refuse(INVALID)
    const path = join(project, file)
    const checked = check(path, 'escribir')
    if (!checked.allowed) refuse(`No se puede escribir en «${file}». ${checked.reason}`)
    // Si la ruta real es otra, pasa por un enlace.
    if (fold(checked.real) !== fold(resolve(path)) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      refuse(`«${file}» pasa por un enlace: no se aplica.`)
    }
  }
}

/**
 * Las rutas que tocaría el PROPIO diff, comprobadas una a una para escribir en el proyecto.
 * Lanza `Refused` si alguna no se puede tocar o el diff hace algo más que crear, editar o borrar texto.
 */
export async function patchFiles(git: Git, project: string, diff: string, check: Checker, signal: AbortSignal): Promise<string[]> {
  const ask = async (args: string[]) => {
    try {
      return await git(project, ['apply', ...args, '-'], { input: diff, signal })
    } catch (error) {
      if (signal.aborted) throw error
      throw new Refused(INVALID)
    }
  }
  // Las líneas de cabecera no se confunden con el contenido, que siempre empieza con +, - o espacio.
  if (/^(index [0-9a-f]+\.\.[0-9a-f]+|(new file|deleted file|old|new) mode) (120000|160000)\r?$/m.test(diff)) {
    refuse('El diff toca un enlace simbólico o un submódulo: no se aplica.')
  }
  const summary = (await ask(['--summary'])).toString('utf8').split('\n').filter(Boolean)
  if (summary.some((line) => !/^ (create mode 100644|delete mode 100(644|755)) /.test(line))) {
    refuse('El diff renombra, copia o cambia permisos: no se aplica.')
  }
  const touched = async (extra: string[]) =>
    nulList(await ask(['--numstat', '-z', ...extra])).map((line) => {
      const [added, , ...rest] = line.split('\t')
      // El nombre es todo lo que sigue al segundo tabulador: puede llevar más.
      const path = rest.join('\t')
      if (added === '-' || !path) refuse(INVALID)
      return path
    })
  const files = await touched([])
  if (files.length === 0) refuse(INVALID)
  // Del revés salen los nombres viejos, en orden inverso o no según la versión de git. Cada parche debe tocar el mismo archivo antes y
  // después: si no, renombra sin decirlo y el nombre viejo quedaría sin comprobar.
  const before = await touched(['-R'])
  const same = (list: string[]) => list.length === files.length && list.every((path, index) => path === files[index])
  if (!same(before) && !same(before.toReversed())) {
    refuse('El diff renombra o copia un archivo sin declararlo: no se aplica.')
  }
  checkFiles(project, files, check)
  await rejectFiltered(git, project, files, signal)
  return files
}

/**
 * `git apply` comprueba todo el diff antes de escribir, pero escribir no es atómico: cortado a medias
 * pueden faltar archivos. Por eso la aplicación real no recibe `signal`; la comprobación sí.
 * Sin `check` deja los cambios sin commit.
 */
export async function applyPatch(git: Git, project: string, diff: string, signal: AbortSignal, check = false): Promise<void> {
  signal.throwIfAborted()
  const flags = ['--whitespace=nowarn', ...(check ? ['--check'] : [])]
  await git(project, ['-c', 'apply.ignoreWhitespace=no', 'apply', ...flags, '-'], {
    input: diff,
    signal: check ? signal : undefined,
  })
}
