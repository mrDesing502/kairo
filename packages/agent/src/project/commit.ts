/** `/commit`: se propone con un índice aparte y se confirma justo el árbol aprobado. Claude no interviene. */
import { copyFileSync, mkdtempSync, statSync, utimesSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { z } from 'zod'
import type { Job, Outcome } from '../worker/worker.js'
import { checkFiles, nulList, previewTooBig, rejectFiltered, TOO_BIG, treeChanges } from './changes.js'
import type { Git } from './git.js'
import { rememberProposal } from './proposals.js'
import { refuse } from './refused.js'
import {
  ask, branchOf, clip, done, fold, openBranch, plural, PROJECT_CHANGED, requireProposed, runApproved, type RepoContext,
} from './repo.js'

export const COMMIT_ACTION = 'hacer-commit'

const HASH = /^[0-9a-f]{40,64}$/

export const commitSchema = z.strictObject({
  proyecto: z.string().min(1).max(300),
  carpeta: z.string().min(1).max(4096),
  rama: z.string().min(1).max(300),
  base: z.string().regex(HASH),
  arbol: z.string().regex(HASH),
  autor: z.string().min(1).max(600),
  confirmador: z.string().min(1).max(600),
  mensaje: z.string().min(1).max(4000),
  archivos: z.array(z.string()).min(1).max(2000),
  avisos: z.array(z.string()).max(20),
  diff: z.string().min(1),
})

const FIXED_WARNINGS = ['Los hooks de git del proyecto no se ejecutan.', 'El commit no va firmado.']
const NO_IDENTITY = 'Git no sabe quién firma el commit: configura user.name y user.email en este equipo.'

/** El nombre y correo que usará git, sin adivinarlos del sistema. */
async function identity(git: Git, project: string, who: 'AUTHOR' | 'COMMITTER', signal: AbortSignal) {
  try {
    const line = (await git(project, ['-c', 'user.useConfigOnly=true', 'var', `GIT_${who}_IDENT`], { signal })).toString('utf8')
    // Sin la fecha y la zona del final.
    return line.trim().replace(/ \d+ [+-]\d{4}$/, '')
  } catch (error) {
    if (signal.aborted) throw error
    refuse(NO_IDENTITY)
  }
}

const list = (files: string[]) => clip(files.slice(0, 20).join(', '), 1000) + (files.length > 20 ? '…' : '')

/** Lo que entraría en el commit. Escribe objetos en git, pero nunca el índice real ni el árbol de trabajo. */
async function snapshot(context: RepoContext, project: string, head: string, signal: AbortSignal) {
  const { git, access } = context
  const read = async (args: string[]) => nulList(await git(project, args, { signal }))
  if ((await read(['ls-files', '-u', '-z'])).length > 0) refuse('Hay conflictos sin resolver en ese proyecto: resuélvelos antes.')
  const staged = await read(['diff', '--cached', '--name-only', '--no-renames', '--ignore-submodules=none', '-z', head, '--'])
  const status = await read(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=dirty'])
  const changed = status.map((entry) => ({ worktree: entry.charAt(1), path: entry.slice(3) }))
  const onlyStaged = staged.length > 0
  const candidates = onlyStaged ? staged : changed.map((each) => each.path)
  if (candidates.length === 0) return null
  if (candidates.length > 2000) refuse(TOO_BIG)
  const nested = candidates.find((path) => path.endsWith('/'))
  if (nested) refuse(`«${nested}» es una carpeta con su propio git: no entra en un commit de Kairo.`)
  const check = await access.checker(project)
  // Antes de añadir: un archivo protegido no llega ni a los objetos de git.
  checkFiles(project, candidates, check)
  await rejectFiltered(git, project, candidates, signal)

  const found = await ask(git, project, ['rev-parse', '--git-path', 'index'], signal)
  if (found === null) refuse('No encontré el índice de ese repositorio.')
  const real = resolve(project, found)
  const folder = mkdtempSync(join(context.base, 'copia-'))
  try {
    const index = join(folder, 'index')
    copyFileSync(real, index)
    // Con su fecha: si no, git daría por iguales archivos cambiados justo después.
    const { atime, mtime } = statSync(real)
    utimesSync(index, atime, mtime)
    const temporary = context.gitWith({ GIT_INDEX_FILE: index })
    const run = (dir: string | null, args: string[], options = {}) =>
      temporary(dir, ['-c', 'core.splitIndex=false', ...args], options)
    if (!onlyStaged) {
      await run(project, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        input: candidates.map((path) => `${path}\u0000`).join(''),
        signal,
      })
    }
    const tree = (await run(project, ['write-tree'], { signal })).toString('utf8').trim()
    // El diff sale del árbol que se confirmará y sin índice: uno manipulado no puede mostrar otra cosa.
    const without = context.gitWith({ GIT_INDEX_FILE: join(folder, 'sin-indice') })
    const { files, patch } = await treeChanges(without, project, head, tree, signal)
    if (patch === null) return null
    checkFiles(project, files, check)
    await rejectFiltered(git, project, files, signal)
    const inside = new Set(files)
    const outside = onlyStaged ? changed.filter((each) => each.worktree !== ' ' || !inside.has(each.path)).map((each) => each.path) : []
    return { tree, files, patch, onlyStaged, outside }
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  }
}

export async function proposeCommit(context: RepoContext, job: Job, message: string): Promise<Outcome> {
  const { order, signal } = job
  const { git, local, sha256 } = context
  const { project, head, branch } = await openBranch(context, order.project, signal)
  const author = await identity(git, project, 'AUTHOR', signal)
  const committer = await identity(git, project, 'COMMITTER', signal)
  const changes = await snapshot(context, project, head, signal)
  if (changes === null) return done('hecha', `No hay cambios que confirmar en ${basename(project)}.`)
  const { tree, files, patch, outside } = changes
  const preview = commitSchema.parse({
    proyecto: basename(project),
    carpeta: project,
    rama: branch,
    base: head,
    arbol: tree,
    autor: author,
    confirmador: committer,
    mensaje: message,
    archivos: files,
    avisos: [
      ...FIXED_WARNINGS,
      ...(outside.length > 0 ? [`Solo entra lo preparado en el índice. Quedan fuera ${plural(outside.length)}: ${list(outside)}`] : []),
    ],
    diff: patch,
  })
  if (previewTooBig(preview)) refuse(TOO_BIG)
  signal.throwIfAborted()
  await rememberProposal(local, order.id, COMMIT_ACTION, preview, sha256)
  await job.requestApproval({ action: COMMIT_ACTION, preview })
  return { kind: 'espera_aprobacion' }
}

/** Que lo firmado sigue siendo lo que se confirmaría ahora. */
async function verify(context: RepoContext, job: Job, content: unknown, signal: AbortSignal) {
  const parsed = commitSchema.safeParse(content)
  if (!parsed.success) refuse('La aprobación no tiene la forma esperada: no se hace nada.')
  const preview = parsed.data
  await requireProposed(context, job, COMMIT_ACTION, content)
  const { project, head, branch } = await openBranch(context, job.order.project, signal)
  if (fold(project) !== fold(preview.carpeta)) refuse(PROJECT_CHANGED)
  if (branch !== preview.rama || head !== preview.base) refuse(PROJECT_CHANGED)
  if ((await identity(context.git, project, 'AUTHOR', signal)) !== preview.autor) refuse(PROJECT_CHANGED)
  if ((await identity(context.git, project, 'COMMITTER', signal)) !== preview.confirmador) refuse(PROJECT_CHANGED)
  const changes = await snapshot(context, project, head, signal)
  if (changes?.tree !== preview.arbol) refuse(PROJECT_CHANGED)
  return { project, preview, onlyStaged: changes.onlyStaged }
}

async function commit(context: RepoContext, checked: Awaited<ReturnType<typeof verify>>, signal: AbortSignal): Promise<Outcome> {
  const { project, preview, onlyStaged } = checked
  const { git } = context
  const { rama, base, arbol, mensaje, archivos } = preview
  signal.throwIfAborted()
  // Desde aquí sin `signal`, como al aplicar un diff: nada a medias.
  const created = (
    await git(project, ['-c', 'i18n.commitEncoding=utf-8', 'commit-tree', arbol, '-p', base, '--no-gpg-sign', '-F', '-'], {
      input: `${mensaje}\n`,
    })
  )
    .toString('utf8')
    .trim()
  const subject = clip(mensaje.split('\n')[0] ?? '', 100)
  try {
    // Con el valor viejo: si la rama se movió, git no la toca.
    await git(project, ['update-ref', '--no-deref', '-m', `commit: ${subject}`, `refs/heads/${rama}`, created, base])
  } catch {
    return done('fallida', PROJECT_CHANGED)
  }
  let pending = ''
  // Si se preparó a mano, el índice ya es el árbol confirmado.
  if (!onlyStaged) {
    try {
      const quiet = new AbortController().signal
      if ((await branchOf(git, project, quiet)) === rama) {
        // Solo las rutas confirmadas, y sin tocar el árbol de trabajo.
        await git(project, ['--literal-pathspecs', 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', created], {
          input: archivos.map((path) => `${path}\u0000`).join(''),
        })
      }
    } catch {
      pending = ' El índice no se pudo actualizar: ejecuta «git reset» en el proyecto.'
    }
  }
  return done('hecha', `Commit ${created.slice(0, 7)} en la rama ${rama} con ${plural(archivos.length)}.${pending}`)
}

export const runCommit = (context: RepoContext, job: Job, approval: Job['approvals'][number]): Promise<Outcome> =>
  runApproved(
    job,
    approval,
    COMMIT_ACTION,
    (content, signal) => verify(context, job, content, signal),
    (checked, signal) => commit(context, checked, signal),
  )
