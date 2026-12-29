/** Lo que npm sí pasa a una consola: el texto de los guiones, para que la persona lo vea antes del «sí». */
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { Checker } from '../policy/access.js'
import { plainName } from './program.js'

export type Script = { nombre: string; texto: string }
export type Scripts = { guiones: Script[]; avisos: string[] }

const MAX_PACKAGE_BYTES = 1024 * 1024
/** Las opciones que no cambian qué guion corre. */
const HARMLESS = new Set(['-s', '--silent', '-q', '--quiet', '--if-present'])
const RUN = new Set(['run', 'run-script', 'rum', 'urn'])
const DIRECT = new Map([['test', 'test'], ['t', 'test'], ['tst', 'test'], ['start', 'start'], ['stop', 'stop'], ['restart', 'restart']])

/** Otros lanzadores de guiones que aquí no se interpretan. */
const OPAQUE = new Set(['yarn', 'yarnpkg', 'pnpm', 'pnpx', 'bun', 'bunx', 'corepack'])
/** Los `.npmrc` con línea propia; el resto se resume, para no pasar del máximo de avisos. */
const MAX_NPMRC = 10

const UNKNOWN = 'No puedo saber qué guiones correrá esto: puede ejecutar guiones que aquí no se muestran.'
const NPX = 'npx puede ejecutar un programa del proyecto o descargar uno de internet.'
const NPMRC = 'puede cambiar qué guiones y qué consola usa npm'

const packageSchema = z.object({ scripts: z.record(z.string(), z.string()).optional() })

function readScripts(project: string, check: Checker): Record<string, string> | null {
  try {
    const found = check(join(project, 'package.json'), 'leer')
    if (!found.allowed || statSync(found.real).size > MAX_PACKAGE_BYTES) return null
    return packageSchema.parse(JSON.parse(readFileSync(found.real, 'utf8').replace(/^\ufeff/, ''))).scripts ?? {}
  } catch {
    return null
  }
}

/** El guion que pide `npm <args>`: `''` si no pide ninguno y `null` si no se sabe. */
function requested(args: string[]): string | null {
  const end = args.indexOf('--')
  const own = end === -1 ? args : args.slice(0, end)
  if (own.some((arg) => arg.startsWith('-') && !HARMLESS.has(arg))) return null
  // Tras `--`, npm lo toma todo como posicional: también el verbo y el nombre del guion.
  const after = end === -1 ? [] : args.slice(end + 1)
  const [verb = '', name = ''] = [...own.filter((arg) => !arg.startsWith('-')), ...after]
  if (RUN.has(verb)) return name
  return DIRECT.get(verb) ?? null
}

const around = (name: string) => [`pre${name}`, name, `post${name}`]

const digest = (content: string | Buffer) => createHash('sha256').update(content).digest('hex')

const sameFolder = (a: string, b: string) => {
  const real = (folder: string) => {
    try {
      return realpathSync.native(folder)
    } catch {
      return resolve(folder)
    }
  }
  return process.platform === 'linux' ? real(a) === real(b) : real(a).toLowerCase() === real(b).toLowerCase()
}

/** La huella, y nunca el contenido: puede llevar tokens. `null` si no hay archivo. */
function npmrcLine(path: string): string | null {
  try {
    const found = statSync(path, { throwIfNoEntry: false })
    if (!found) return null
    if (found.isFile() && found.size <= MAX_PACKAGE_BYTES) {
      return `Hay un .npmrc en ${path} (SHA-256 ${digest(readFileSync(path))}): ${NPMRC}.`
    }
  } catch {
    // Se dice abajo.
  }
  return `No pude leer el .npmrc en ${path}: ${NPMRC}.`
}

/** Los del proyecto y sus carpetas superiores (la raíz de un monorepo), del más cercano al más lejano. */
function npmrcWarnings(project: string): string[] {
  const lines: string[] = []
  let folder = project
  for (;;) {
    // El personal de la persona no es del proyecto.
    const line = sameFolder(folder, homedir()) ? null : npmrcLine(join(folder, '.npmrc'))
    if (line) lines.push(line)
    const parent = dirname(folder)
    if (parent === folder) break
    folder = parent
  }
  if (lines.length <= MAX_NPMRC) return lines
  const rest = lines.slice(MAX_NPMRC - 1)
  return [
    ...lines.slice(0, MAX_NPMRC - 1),
    `Hay ${rest.length} .npmrc más en carpetas superiores (huella conjunta ${digest(rest.join('\n'))}): ${NPMRC}.`,
  ]
}

/** `node --run` también pasa el guion a una consola. */
const nodeRuns = (args: string[]) => args.some((arg) => arg === '--run' || arg.startsWith('--run='))

export function describeScripts(program: string, args: string[], project: string, check: Checker): Scripts {
  const tool = plainName(program)
  if (OPAQUE.has(tool) || (tool === 'node' && nodeRuns(args))) return { guiones: [], avisos: [UNKNOWN] }
  if (tool === 'npx') return { guiones: [], avisos: [NPX, ...npmrcWarnings(project)] }
  if (tool !== 'npm') return { guiones: [], avisos: [] }
  const avisos = npmrcWarnings(project)
  const name = requested(args)
  if (name === '') return { guiones: [], avisos }
  if (name === null) return { guiones: [], avisos: [...avisos, UNKNOWN] }
  const scripts = readScripts(project, check)
  if (scripts === null) {
    return {
      guiones: [],
      avisos: [...avisos, 'No pude leer un package.json en esa carpeta: npm puede usar el guion de una carpeta superior.'],
    }
  }
  const has = (each: string) => Object.hasOwn(scripts, each)
  // Sin guion propio, `restart` es parar y arrancar.
  const combined = name === 'restart' && !has('restart')
  const names = name === 'restart' ? [...around('restart'), ...around('stop'), ...around('start')] : around(name)
  const guiones = [...new Set(names)].flatMap((each) => (has(each) ? [{ nombre: each, texto: scripts[each] ?? '' }] : []))
  // Aunque haya `pre` o `post`: sin el principal, npm hace otra cosa.
  for (const each of (combined ? ['start', 'stop'] : [name]).filter((main) => !has(main))) {
    const then = each === 'start' ? 'npm intentará ejecutar «node server.js»' : 'npm decidirá qué hacer'
    avisos.push(`No hay un guion «${each}» en package.json: ${then}.`)
  }
  return { guiones, avisos }
}
