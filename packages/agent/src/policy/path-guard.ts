import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path'
import { dataDir } from '../config/paths.js'

export type PathMode = 'leer' | 'escribir'

export type PathOptions = {
  /** Carpetas que tampoco se leen ni se escriben (la de `--datos`, por ejemplo). */
  exclude?: string[]
  /** Carpetas que se leen pero donde no se escribe (el vault). */
  readOnly?: string[]
  env?: Record<string, string | undefined>
  home?: string
}

/**
 * Quien llama debe abrir `real`, nunca la ruta que pidió: es la única que se comprobó.
 * Límite conocido: entre comprobar y usar, otro programa del equipo puede cambiar una carpeta por un enlace.
 */
export type PathCheck = { allowed: true; real: string } | { allowed: false; reason: string }

const windows = process.platform === 'win32'
const ignoresCase = windows || process.platform === 'darwin'

const INVALID = 'La ruta no es válida.'
const PROTECTED = 'Está en una zona protegida.'
const OUTSIDE = 'Está fuera de las carpetas permitidas.'
const UNCHECKED = 'No se pudo comprobar la ruta.'

const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|(com|lpt)[0-9¹²³])\s*(\..*)?$/i
// `.git` entero: un hook ejecuta código y `config` puede llevar un token en la URL.
const SECRET_NAME =
  /^(\.ssh|\.aws|\.gnupg|\.claude|\.git|\.git-credentials|\.npmrc|\.netrc|_netrc|\.pypirc|\.docker|\.kube)$|credentials\.json$|^client_secret.*\.json$|firebase-adminsdk.*\.json$|^\.env|^id_|^service[-_]account.*\.json$|\.(env|pem|key|pfx|p12|ppk|p8|jks|keystore)$/i

class Denied extends Error {}

function deny(reason: string): never {
  throw new Denied(reason)
}

const segments = (path: string) => path.split(windows ? /[\\/]+/ : /\/+/).filter(Boolean)
const fold = (part: string) => (ignoresCase ? part.normalize('NFC').toLowerCase() : part)

/** Por segmentos, no por texto: `kairo-otro` no está dentro de `kairo`. */
function contains(folder: string, path: string, same: (part: string) => string): boolean {
  const parts = segments(path).map(same)
  return segments(folder).every((part, index) => same(part) === parts[index])
}

/** Laxa, para excluir: ante la duda, está dentro. */
const isInside = (path: string, folder: string) => contains(folder, path, fold)

/** Estricta, para permitir, y solo entre rutas reales: `café` puede ser dos carpetas distintas. */
const isUnderRoot = (path: string, root: string) =>
  contains(root, path, (part) => (windows && /^[a-z]:$/i.test(part) ? part.toUpperCase() : part))

/** Lo que se puede rechazar sin tocar el disco. */
function parseInput(path: string): string {
  if (typeof path !== 'string' || path === '' || /\p{Cc}/u.test(path)) deny(INVALID)
  // UNC, `\\?\` y `\\.\`.
  if (/^[\\/]{2}/.test(path) || !isAbsolute(path)) deny(INVALID)
  // Sin unidad, `\x` depende de cuál sea la actual; un `:` después de ella es un flujo alterno.
  if (windows && (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':') || /[<>"|?*]/.test(path))) deny(INVALID)
  for (const part of path.split(/[\\/]/)) {
    if (part === '.' || part === '') continue
    // Incluye `..`: Windows recorta los puntos y espacios finales, y el nombre acaba siendo otro.
    if (/[. ]$/.test(part) || RESERVED.test(part)) deny(INVALID)
  }
  return resolve(path)
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code

/** La ruta sin enlaces ni nombres cortos; lo que aún no existe se añade al ancestro que sí. */
function realPath(path: string): string {
  const missing: string[] = []
  let current = path
  for (;;) {
    try {
      lstatSync(current)
      break
    } catch (error) {
      const code = errorCode(error)
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || dirname(current) === current) deny(UNCHECKED)
      missing.unshift(basename(current))
      current = dirname(current)
    }
  }
  // Un enlace roto existe para `lstat` pero aquí falla, y se niega.
  const real = realpathSync.native(current)
  // Una unidad de red se resuelve a UNC.
  if (/^[\\/]{2}/.test(real)) deny(INVALID)
  if (missing.length === 0) return real
  if (!statSync(real).isDirectory()) deny(INVALID)
  return join(real, ...missing)
}

/** Las carpetas tal como se escribieron y como son en disco. */
function bothForms(folders: (string | undefined)[]): string[] {
  return folders.flatMap((folder) => {
    if (!folder || !isAbsolute(folder)) return []
    try {
      return [resolve(folder), realpathSync.native(folder)]
    } catch {
      return [resolve(folder)]
    }
  })
}

function protectedFolders({ exclude = [], env = process.env, home = homedir() }: PathOptions): string[] {
  const system = windows
    ? [
        'C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData',
        ...[process.env, env].flatMap((each) => [
          each.SystemRoot, each.ProgramFiles, each['ProgramFiles(x86)'], each.ProgramW6432, each.ProgramData,
        ]),
      ]
    : ['/System', '/Library']
  // La carpeta de datos por defecto se excluye siempre, aunque las opciones digan otra cosa.
  const data = [dataDir(process.platform, process.env, homedir()), dataDir(process.platform, env, home)]
  return bothForms([...system, ...data, ...exclude])
}

function assertOpen(path: string, mode: PathMode, excluded: string[], readOnly: string[]) {
  const parts = segments(path)
  if (parts.some((part) => SECRET_NAME.test(part))) deny(PROTECTED)
  if (excluded.some((folder) => isInside(path, folder))) deny(PROTECTED)
  if (mode === 'escribir' && readOnly.some((folder) => isInside(path, folder))) deny('En esa carpeta no se escribe.')
}

/** La ruta real, si no está protegida ni como se pidió ni como es. */
function openPath(path: string, mode: PathMode, options: PathOptions): string {
  const requested = parseInput(path)
  const excluded = protectedFolders(options)
  const readOnly = bothForms(options.readOnly ?? [])
  assertOpen(requested, mode, excluded, readOnly)
  const real = realPath(requested)
  assertOpen(real, mode, excluded, readOnly)
  return real
}

function guarded(work: () => string): PathCheck {
  try {
    return { allowed: true, real: work() }
  } catch (error) {
    return { allowed: false, reason: error instanceof Denied ? error.message : UNCHECKED }
  }
}

/** Una raíz que no se puede resolver no aprueba nada. */
function realRoot(root: string): string[] {
  try {
    return [realPath(parseInput(root))]
  } catch {
    return []
  }
}

/** Niega por defecto y nunca lanza. */
export function checkPath(path: string, mode: PathMode, roots: string[], options: PathOptions = {}): PathCheck {
  return guarded(() => {
    const real = openPath(path, mode, options)
    if (!roots.flatMap(realRoot).some((root) => isUnderRoot(real, root))) deny(OUTSIDE)
    if (mode === 'escribir') {
      const found = statSync(real, { throwIfNoEntry: false })
      // Otro enlace físico puede estar fuera de la carpeta aprobada.
      if (found?.isFile() && found.nlink > 1) deny('El archivo tiene otro enlace fuera de la vista.')
    }
    return real
  })
}

/** Una carpeta que la persona quiere aprobar. */
export function checkRoot(path: string, options: PathOptions = {}): PathCheck {
  return guarded(() => {
    const real = openPath(path, 'leer', options)
    if (!statSync(real).isDirectory()) deny('No es una carpeta.')
    if (parse(real).root === real) deny('Es un disco completo.')
    const home = bothForms([options.home ?? homedir()])
    if (home.some((each) => isInside(each, real))) deny('Es tu carpeta personal o una que la contiene.')
    return real
  })
}
