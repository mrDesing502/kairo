import { readdirSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { Access } from '../policy/access.js'
import { GitError, type Git } from './git.js'
import { refuse } from './refused.js'

const fold = (name: string) => name.normalize('NFC').toLowerCase()

function subfolders(folder: string): string[] {
  try {
    // Un enlace o junction no cuenta como carpeta.
    return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [join(folder, entry.name)] : []))
  } catch {
    return []
  }
}

/** La carpeta aprobada, o subcarpeta directa de una, que se llama `name`. */
export async function findProject(access: Access, name: string | null): Promise<string> {
  if (!name) refuse('Di en qué proyecto: /pedir @proyecto <texto>, con el nombre de una carpeta aprobada.')
  if (/[\\/:]/.test(name) || name === '.' || name === '..') refuse('El proyecto es solo el nombre de la carpeta, no una ruta.')
  const approved = await access.approved()
  const candidates = new Set(
    [...approved, ...approved.flatMap(subfolders)].filter((folder) => fold(basename(folder)) === fold(name)),
  )
  const open: string[] = []
  for (const folder of candidates) {
    if ((await access.checker(folder))(folder, 'leer').allowed) open.push(folder)
  }
  const [first, ...others] = open
  if (first === undefined) {
    refuse(`No encontré «${name}» en ninguna carpeta aprobada de este equipo. Revisa /carpetas.`)
  }
  if (others.length > 0) refuse(`Hay más de una carpeta «${name}» aprobada: cambia el nombre de una o quita una con /carpetas.`)
  return first
}

const FILTERS = String.raw`^filter\..*\.(clean|smudge|process)$`

/** Niega si el propio repositorio (también vía `include.path`) define alguna clave que casa con `pattern`. */
export async function rejectLocalConfig(git: Git, project: string, pattern: string, message: string, signal: AbortSignal): Promise<void> {
  let listed: Buffer
  try {
    listed = await git(project, ['config', '--show-scope', '-z', '--get-regexp', pattern], { signal })
  } catch (error) {
    if (signal.aborted) throw error
    // 1: no hay ninguno. Cualquier otra cosa no permite saberlo.
    if (error instanceof GitError && error.status === 1) return
    refuse('No pude revisar la configuración de ese repositorio, así que no trabajo en él.')
  }
  // Pares «alcance, clave y valor».
  const scopes = listed.toString('utf8').split('\u0000').filter((_, index) => index % 2 === 0)
  if (scopes.some((scope) => scope === 'local' || scope === 'worktree')) refuse(message)
}

const HOOKS = String.raw`^hook\..*`

/**
 * Un filtro o un hook definido por el propio repositorio es un programa que git ejecutaría
 * (`core.hooksPath` no desactiva los hooks de la configuración). Los del sistema y los de la persona sí valen.
 */
export async function rejectLocalPrograms(git: Git, project: string, signal: AbortSignal): Promise<void> {
  const rejected = (what: string) =>
    `Ese repositorio define ${what} de git en su propia configuración, que ejecutaría un programa: no trabajo en él.`
  await rejectLocalConfig(git, project, FILTERS, rejected('un filtro'), signal)
  await rejectLocalConfig(git, project, HOOKS, rejected('un hook'), signal)
}

/** Desde aquí git respeta `GIT_NO_LAZY_FETCH`: antes, un repositorio hostil podía lanzar un programa al leerlo. */
const MIN_GIT = [2, 45] as const

function isRecent(version: string): boolean {
  const found = /^git version (\d+)\.(\d+)/.exec(version)
  if (!found) return false
  const [major, minor] = [Number(found[1]), Number(found[2])]
  return major > MIN_GIT[0] || (major === MIN_GIT[0] && minor >= MIN_GIT[1])
}

/** El commit actual, si la carpeta es la raíz de un repositorio git sin filtros propios. */
export async function headCommit(git: Git, project: string, signal: AbortSignal): Promise<string> {
  const ask = async (args: string[], message: string) => {
    try {
      return (await git(project, args, { signal })).toString('utf8').replace(/\r?\n$/, '')
    } catch (error) {
      if (signal.aborted) throw error
      refuse(error instanceof GitError && error.reason === 'sin_git' ? 'No encontré git en este equipo.' : message)
    }
  }
  if (!isRecent(await ask(['version'], 'No pude comprobar la versión de git.'))) {
    refuse(`Actualiza git en este equipo: hace falta la versión ${MIN_GIT.join('.')} o posterior.`)
  }
  const notRepo = 'Por ahora solo trabajo en la raíz de un repositorio git, y esa carpeta no lo es.'
  const top = await ask(['rev-parse', '--show-toplevel'], notRepo)
  if (fold(realpathSync.native(top)) !== fold(realpathSync.native(project))) refuse(notRepo)
  await rejectLocalPrograms(git, project, signal)
  return ask(['rev-parse', '--verify', 'HEAD^{commit}'], 'Ese repositorio todavía no tiene ningún commit.')
}
