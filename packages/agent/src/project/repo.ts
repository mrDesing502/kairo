/** Lo común de commit y push: en qué rama está el proyecto y cómo se ejecuta lo ya aprobado. */
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { Access } from '../policy/access.js'
import type { LocalState } from '../store/sqlite-store.js'
import type { Job, Outcome } from '../worker/worker.js'
import { GitError, type Git } from './git.js'
import { findProject, headCommit } from './project.js'
import { wasProposed } from './proposals.js'
import { Refused, refuse } from './refused.js'

export type RepoContext = {
  access: Access
  local: LocalState
  sha256: (text: string) => string
  git: Git
  /** Otro git igual, con variables extra. */
  gitWith: (env: Record<string, string>) => Git
  /** La carpeta propia para temporales. */
  base: string
}

export const done = (status: 'hecha' | 'fallida', result: string): Outcome => ({ kind: 'terminada', status, result })

/** Lo que la base puede guardar, por caracteres. */
export const clip = (text: string, max: number) =>
  Array.from(text)
    .filter((char) => char !== '\u0000' && !/\p{Surrogate}/u.test(char))
    .slice(0, max)
    .join('')

export const plural = (count: number) => (count === 1 ? '1 archivo' : `${count} archivos`)

export const fold = (name: string) => name.normalize('NFC').toLowerCase()

export const PROJECT_CHANGED = 'El proyecto cambió mientras esperaba tu aprobación. No toqué nada: vuelve a pedirlo.'

/** La salida de git sin el salto final; `null` si git dice que no (código 1). */
export async function ask(git: Git, dir: string, args: string[], signal: AbortSignal): Promise<string | null> {
  try {
    return (await git(dir, args, { signal })).toString('utf8').replace(/\r?\n$/, '')
  } catch (error) {
    if (!signal.aborted && error instanceof GitError && error.status === 1) return null
    throw error
  }
}

const PROTECTED_BRANCHES = ['main', 'master', 'dev', 'develop']

export const isProtectedBranch = (branch: string) => PROTECTED_BRANCHES.includes(branch.toLowerCase())

const IN_PROGRESS: [string, string][] = [
  ['MERGE_HEAD', 'un merge'],
  ['rebase-merge', 'un rebase'],
  ['rebase-apply', 'un rebase'],
  ['CHERRY_PICK_HEAD', 'un cherry-pick'],
  ['REVERT_HEAD', 'un revert'],
  ['sequencer', 'un cherry-pick o un revert'],
]

/** La rama actual, o `null` con HEAD desprendido. */
export async function branchOf(git: Git, project: string, signal: AbortSignal): Promise<string | null> {
  const ref = await ask(git, project, ['symbolic-ref', '-q', 'HEAD'], signal)
  return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null
}

const contains = (folder: string, path: string) => {
  const inside = relative(folder, path)
  return !(inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
}

/** Dónde están de verdad los datos de git; los objetos y las referencias podrían ser un enlace. */
const GIT_DATA = ['--git-common-dir', '--absolute-git-dir', '--git-path', 'objects', '--git-path', 'refs']
const GIT_DATA_LINES = 4
const UNREADABLE = 'No pude revisar ese repositorio, así que no trabajo en él.'

const revParse = async (git: Git, project: string, args: string[], signal: AbortSignal) =>
  ((await ask(git, project, ['rev-parse', '--path-format=absolute', ...args], signal)) ?? '').split(/\r?\n/)

async function requireInside(access: Access, project: string, found: string[]) {
  const allowed = [join(realpathSync.native(project), '.git'), ...(await access.approved())]
  for (const path of found) {
    if (!allowed.some((folder) => contains(folder, realpathSync.native(path)))) {
      refuse('Los datos de git de ese proyecto están fuera de él y de las carpetas aprobadas: no trabajo en él.')
    }
  }
}

/** Niega un proyecto cuyo `.git` lleva a un repositorio que la persona no aprobó: Claude lo leería. */
export async function requireOwnGitData({ access, git }: RepoContext, project: string, signal: AbortSignal): Promise<void> {
  const found = await revParse(git, project, GIT_DATA, signal)
  if (found.length !== GIT_DATA_LINES) refuse(UNREADABLE)
  await requireInside(access, project, found)
}

/**
 * Niega un repositorio cuyos datos están en otro sitio (un `.git` puede apuntar a cualquiera), con la
 * historia injertada o recortada (lo mostrado podría no ser lo que se sube) o con algo a medias.
 */
async function requireSoundRepo({ access, git }: RepoContext, project: string, signal: AbortSignal) {
  const paths = ['info/grafts', ...IN_PROGRESS.map(([file]) => file)]
  // Todo en una llamada: en Windows cada proceso cuesta.
  const lines = await revParse(
    git,
    project,
    [...GIT_DATA, '--is-shallow-repository', ...paths.flatMap((each) => ['--git-path', each])],
    signal,
  )
  const [shallow = '', grafts = '', ...pending] = lines.slice(GIT_DATA_LINES)
  if (pending.length !== IN_PROGRESS.length) refuse(UNREADABLE)
  await requireInside(access, project, lines.slice(0, GIT_DATA_LINES))
  if (existsSync(grafts)) refuse('Ese repositorio tiene injertos de historia (info/grafts): no hago commit ni push en él.')
  if (shallow !== 'false') refuse('Ese repositorio es superficial (le falta historia): no hago commit ni push en él.')
  const found = pending.findIndex((path) => existsSync(path))
  if (found !== -1) refuse(`Hay ${IN_PROGRESS[found]?.[1]} a medias en ese proyecto: termínalo o cancélalo antes.`)
}

/** El proyecto de la orden, listo para un commit o un push: en una rama propia y sin nada a medias. */
export async function openBranch(context: RepoContext, name: string | null, signal: AbortSignal) {
  const { access, git } = context
  const project = await findProject(access, name)
  const head = await headCommit(git, project, signal)
  await requireSoundRepo(context, project, signal)
  const branch = await branchOf(git, project, signal)
  if (branch === null) refuse('El proyecto no está en una rama (HEAD desprendido): cambia a una rama y vuelve a pedirlo.')
  if (isProtectedBranch(branch)) refuse(`No hago commit ni push en «${branch}»: crea una rama de trabajo y vuelve a pedirlo.`)
  // Una rama que apunta a otra movería la otra.
  if ((await ask(git, project, ['symbolic-ref', '-q', '--no-recurse', 'HEAD'], signal)) !== `refs/heads/${branch}`) {
    refuse('La rama actual es un atajo a otra rama (referencia simbólica): no hago commit ni push en ella.')
  }
  return { project, head, branch }
}

/**
 * El único camino de una aprobación de commit o push: se comprueba antes de gastarla y otra vez,
 * sobre lo firmado, ya dentro del efecto.
 */
export async function runApproved<T>(
  job: Job,
  approval: Job['approvals'][number],
  action: string,
  verify: (content: unknown, signal: AbortSignal) => Promise<T>,
  act: (checked: T, signal: AbortSignal) => Promise<Outcome>,
): Promise<Outcome> {
  await verify(approval.preview, job.signal)
  return job.withApproval(approval, action, approval.preview, async (content, signal) => {
    let checked: T
    try {
      checked = await verify(content, signal)
    } catch (error) {
      if (error instanceof Refused) return done('fallida', error.message)
      throw error
    }
    return act(checked, signal)
  })
}

/** Que este equipo propuso justo eso para esta orden. */
export async function requireProposed({ local, sha256 }: RepoContext, job: Job, action: string, content: unknown) {
  if (!(await wasProposed(local, job.order.id, action, content, sha256))) {
    refuse('Este equipo no propuso ese cambio, o no es el que propuso: no se hace nada.')
  }
}
