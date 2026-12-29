/** Qué programa se lanzará, buscado a mano en el PATH: nunca en el proyecto ni en la carpeta actual. */
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { refuse } from './refused.js'

const windows = process.platform === 'win32'

const SHELLS = new Set(['cmd', 'powershell', 'pwsh', 'bash', 'sh', 'zsh', 'dash', 'fish', 'wsl'])
/** Las que `npm run` añade al PATH de Kairo: programas de un proyecto. */
const INJECTED = /[\\/](node_modules[\\/]\.bin|node-gyp-bin)[\\/]*$/i

export type Program = {
  programa: string
  /** Lo que va antes de los argumentos de la persona. */
  inicio: string[]
}

/** El nombre sin extensión ni mayúsculas. */
export const plainName = (name: string) => name.toLowerCase().replace(/\.(exe|cmd|bat)$/, '')

const real = (path: string) => {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

const contains = (folder: string, path: string) => {
  const inside = relative(folder, path)
  return !(inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
}

/** Las carpetas del PATH donde sí se busca, y las únicas que hereda el programa. */
export function searchFolders(path: string, project: string): string[] {
  const inside = real(project)
  return path
    .split(delimiter)
    .map((entry) => (windows ? entry.replaceAll('"', '') : entry))
    .filter((entry) => {
      // En Windows, `\x` depende de la unidad actual.
      if (!(windows ? /^[a-z]:[\\/]/i.test(entry) : isAbsolute(entry))) return false
      return ![resolve(entry), real(entry)].some((each) => INJECTED.test(each) || contains(inside, each))
    })
}

function isProgram(path: string, project: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (!windows) accessSync(path, constants.X_OK)
    // Un enlace que lleva dentro del proyecto es un programa del proyecto.
    return !contains(real(project), real(path))
  } catch {
    return false
  }
}

function rejectName(name: string) {
  if (SHELLS.has(name)) refuse('Eso es un intérprete de consola: Kairo no lo lanza. Pide directamente el programa.')
  if (name === 'git') refuse('Para git usa /commit y /push.')
}

/** `npm` y `npx` son guiones `.cmd` en Windows: se lanza su código con node, sin consola. */
function npmProgram(tool: string, folder: string, folders: string[], project: string): Program {
  const cli = join(folder, 'node_modules', 'npm', 'bin', `${tool}-cli.js`)
  const node = [folder, ...folders].map((each) => join(each, 'node.exe')).find((each) => isProgram(each, project))
  if (!node || !isProgram(cli, project)) refuse(`Encontré ${tool}, pero no su instalación completa de Node.`)
  return { programa: node, inicio: [cli] }
}

function findInWindows(name: string, folders: string[], project: string): Program | null {
  const plain = plainName(name)
  const npm = (plain === 'npm' || plain === 'npx') && !/\.(exe|bat)$/i.test(name)
  const script = /\.(cmd|bat)$/i.test(name)
  const onlyExe = 'En Windows Kairo solo lanza programas .exe (además de npm y npx): un .cmd o .bat necesitaría la consola.'
  if (script && !npm) refuse(onlyExe)
  for (const folder of folders) {
    const exe = join(folder, `${plain}.exe`)
    if (!script && isProgram(exe, project)) return { programa: exe, inicio: [] }
    // La primera carpeta que lo tiene decide, como en la consola.
    if (['.bat', '.cmd'].some((extension) => isProgram(join(folder, `${plain}${extension}`), project))) {
      if (npm) return npmProgram(plain, folder, folders, project)
      refuse(onlyExe)
    }
  }
  return null
}

function findInPosix(name: string, folders: string[], project: string): Program | null {
  const found = folders.map((folder) => join(folder, name)).find((path) => isProgram(path, project))
  return found ? { programa: found, inicio: [] } : null
}

export function findProgram(name: string, folders: string[], project: string): Program {
  if (/[\\/:]/.test(name) || name === '.' || name === '..') refuse('Escribe solo el nombre del programa, sin ruta.')
  rejectName(plainName(name))
  const found = (windows ? findInWindows : findInPosix)(name, folders, project)
  if (!found) refuse(`No encontré el programa «${name}» en el PATH de este equipo (no busco dentro del proyecto).`)
  // Un atajo o un nombre corto de Windows podrían esconder un intérprete.
  if (!found.inicio.length) rejectName(plainName(basename(real(found.programa))))
  return found
}
