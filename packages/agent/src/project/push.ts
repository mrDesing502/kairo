/** `/push`: la rama actual a `origin`, sin forzar y solo lo que la persona vio. Claude no interviene. */
import { basename, isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Job, Outcome } from '../worker/worker.js'
import { nulList, previewTooBig, rejectFiltered, TOO_BIG } from './changes.js'
import { GitError } from './git.js'
import { rejectLocalConfig } from './project.js'
import { rememberProposal } from './proposals.js'
import { refuse } from './refused.js'
import {
  ask, clip, done, fold, openBranch, PROJECT_CHANGED, requireProposed, runApproved, type RepoContext,
} from './repo.js'

export const PUSH_ACTION = 'hacer-push'

const HASH = /^[0-9a-f]{40,64}$/
const MAX_COMMITS = 200

export const pushSchema = z.strictObject({
  proyecto: z.string().min(1).max(300),
  carpeta: z.string().min(1).max(4096),
  url: z.string().min(1).max(2000),
  rama: z.string().min(1).max(300),
  commit: z.string().regex(HASH),
  /** El commit que la rama tiene hoy en el remoto; `null` si es nueva. */
  remoto: z.string().regex(HASH).nullable(),
  commits: z.array(z.strictObject({ hash: z.string().regex(HASH), asunto: z.string().max(1000) })).max(MAX_COMMITS),
  archivos: z.array(z.string()).max(2000),
  avisos: z.array(z.string()).max(20),
})

export type PushOptions = {
  /** Admite una ruta local como remoto. Solo lo dan las pruebas: ni el repositorio ni el entorno pueden. */
  allowLocalRemote?: boolean
  /** Lo que se espera al remoto. */
  networkTimeoutMs?: number
}

/**
 * Lo que el repositorio no puede decidir: qué programa habla con el remoto ni a dónde.
 * Incluye un remoto llamado como una URL: `git push <url>` lo usaría en su lugar.
 */
const HAZARDS = String.raw`^(core\.(sshcommand|gitproxy|askpass|alternaterefscommand)|(credential|url|http|push|protocol|ssh)\..*|remote\..*\.(vcs|receivepack|uploadpack|proxy|mirror|push)|remote\..*[/:@\\].*\.[^.]*)$`

/** Nada abre ventanas ni pide una contraseña. */
const QUIET = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' }

const NOT_ALLOWED = 'La URL de origin no se admite: solo https o ssh (usuario@servidor:ruta).'
const WITH_SECRET = 'La URL de origin lleva un usuario, contraseña o token dentro: quítalo y deja que git use tu acceso guardado.'
const PULL_FIRST = 'El remoto tiene cambios que este equipo no tiene en la rama: trae los cambios (git pull) y vuelve a pedirlo.'
const NO_REMOTE = 'No pude hablar con el remoto. Revisa la conexión y tu acceso.'

/** Nunca repite la URL: puede llevar un secreto. */
function checkUrl(url: string, allowLocal: boolean): void {
  if (url.startsWith('-') || /[\p{Cc}\p{Cf}]/u.test(url) || /^[a-z0-9+.-]*::/i.test(url)) refuse(NOT_ALLOWED)
  if (allowLocal && isAbsolute(url) && !/^[\\/]{2}/.test(url)) return
  // Solo ASCII visible: ni letras que imitan a otras ni barras invertidas que cambian el servidor.
  if (/[^\x21-\x7e]/.test(url) || url.includes('\\')) refuse(NOT_ALLOWED)
  if (/^(https|ssh):\/\//i.test(url)) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return refuse(NOT_ALLOWED)
    }
    const https = parsed.protocol === 'https:'
    if (parsed.password || (https && parsed.username) || parsed.search || parsed.hash) refuse(WITH_SECRET)
    if (parsed.hostname.startsWith('-') || parsed.username.startsWith('-') || !parsed.hostname) refuse(NOT_ALLOWED)
    return
  }
  // La forma corta de ssh exige el usuario (sin él parece una ruta o una unidad) y una «/»:
  // sin ella, git buscaría primero `.git/remotes/<url>`.
  if (/^[a-z0-9_][a-z0-9._-]*@[a-z0-9][a-z0-9.-]*:(?!\/\/)(?=.*\/)[^:].*$/i.test(url)) return
  refuse(NOT_ALLOWED)
}

/** La única URL a la que se subiría, ya revisada. */
async function originUrl(context: RepoContext, project: string, options: PushOptions, signal: AbortSignal): Promise<string> {
  const { git } = context
  await rejectLocalConfig(
    git,
    project,
    HAZARDS,
    'La configuración de ese repositorio cambia cómo o a dónde se sube (o ejecutaría un programa): no subo nada.',
    signal,
  )
  let listed: string
  try {
    listed = (await git(project, ['remote', 'get-url', '--push', '--all', 'origin'], { signal })).toString('utf8')
  } catch (error) {
    if (signal.aborted) throw error
    return refuse('Ese proyecto no tiene un remoto «origin».')
  }
  const [url = '', ...others] = listed.split(/\r?\n/).filter(Boolean)
  if (others.length > 0) refuse('origin tiene más de una URL de subida: deja solo una.')
  checkUrl(url, options.allowLocalRemote === true)
  // Al pasarla directa, git la podría reescribir otra vez con reglas de la configuración global.
  const rules = (await ask(git, project, ['config', '-z', '--get-regexp', String.raw`^url\..*\.(insteadof|pushinsteadof)$`], signal)) ?? ''
  const prefixes = nulList(Buffer.from(rules)).map((entry) => entry.slice(entry.indexOf('\n') + 1))
  if (prefixes.some((prefix) => prefix !== '' && url.startsWith(prefix))) {
    refuse('Tu configuración de git reescribiría esa URL al subir: pon en origin la dirección definitiva.')
  }
  return url
}

/** git hablando con el remoto: solo https y ssh, callado y con tiempo máximo. */
async function network(
  context: RepoContext, project: string, options: PushOptions, args: string[], signal?: AbortSignal,
): Promise<string> {
  const { git, gitWith } = context
  const limit = AbortSignal.timeout(options.networkTimeoutMs ?? 120_000)
  const both = signal ? AbortSignal.any([signal, limit]) : limit
  const ownSsh = await ask(git, project, ['config', '--get', 'core.sshCommand'], both)
  const config = [
    'protocol.allow=never',
    'protocol.https.allow=always',
    'protocol.ssh.allow=always',
    ...(options.allowLocalRemote ? ['protocol.file.allow=always'] : []),
    // Sin esto, ssh se quedaría esperando una contraseña. El de la persona se respeta.
    ...(ownSsh === null ? ['core.sshCommand=ssh -o BatchMode=yes'] : []),
  ]
  const output = await gitWith(QUIET)(project, [...config.flatMap((each) => ['-c', each]), ...args], { signal: both })
  return output.toString('utf8')
}

/** Las puntas del remoto: la rama por defecto y el commit de cada referencia. */
async function remoteRefs(context: RepoContext, project: string, url: string, options: PushOptions, signal?: AbortSignal) {
  const lines = (await network(context, project, options, ['ls-remote', '--symref', '--', url], signal)).split('\n')
  const refs = new Map<string, string>()
  let defaultBranch: string | null = null
  for (const line of lines) {
    const [value = '', name = ''] = line.split('\t')
    if (value.startsWith('ref: refs/heads/') && name === 'HEAD') defaultBranch = value.slice('ref: refs/heads/'.length)
    else if (HASH.test(value)) refs.set(name, value)
  }
  return { defaultBranch, refs }
}

/**
 * Lo que hay ahora en el proyecto y en el remoto; niega si no se puede subir sin forzar.
 * Con `signed`, a una URL distinta de la aprobada ni se le habla.
 */
async function inspect(context: RepoContext, job: Job, options: PushOptions, signal: AbortSignal, signed?: string) {
  const { git } = context
  const { project, head, branch } = await openBranch(context, job.order.project, signal)
  // Según su versión, el propio `git push` actualiza esta referencia y movería la rama a la que apunte.
  if ((await ask(git, project, ['symbolic-ref', '-q', `refs/remotes/origin/${branch}`], signal)) !== null) {
    refuse('La referencia local de esa rama en origin es un atajo a otra (referencia simbólica): no subo nada.')
  }
  const url = await originUrl(context, project, options, signal)
  if (signed !== undefined && url !== signed) refuse(PROJECT_CHANGED)
  let remote: Awaited<ReturnType<typeof remoteRefs>>
  try {
    remote = await remoteRefs(context, project, url, options, signal)
  } catch (error) {
    if (signal.aborted || !(error instanceof GitError || (error instanceof Error && error.name === 'TimeoutError'))) throw error
    return refuse(NO_REMOTE)
  }
  if (remote.defaultBranch !== null && fold(remote.defaultBranch) === fold(branch)) {
    refuse(`«${branch}» es la rama por defecto del remoto: no subo ahí.`)
  }
  const current = remote.refs.get(`refs/heads/${branch}`) ?? null
  if (current !== null && current !== head) {
    // Falla igual si no se conoce ese commit.
    try {
      await git(project, ['merge-base', '--is-ancestor', current, head], { signal })
    } catch (error) {
      if (signal.aborted) throw error
      refuse(PULL_FIRST)
    }
  }
  return { project, head, branch, url, current, known: [...new Set(remote.refs.values())] }
}

/** Los commits que el remoto todavía no tiene, del más antiguo al más nuevo, y todo lo que tocan. */
async function outgoing(context: RepoContext, project: string, head: string, known: string[], signal: AbortSignal) {
  const { git } = context
  // Se excluye lo que el remoto dice tener, no las referencias locales, que el repositorio puede inventar.
  const checked = known.length === 0 ? '' : (await git(project, ['cat-file', '--batch-check'], { input: known.map((each) => `${each}\n`).join(''), signal })).toString('utf8')
  const local = checked.split('\n').flatMap((line) => {
    const [hash = '', type] = line.split(' ')
    return type === 'commit' || type === 'tag' ? [hash] : []
  })
  const range = [head, ...local.map((each) => `^${each}`)].join('\n')
  const hashes = (await git(project, ['rev-list', '--reverse', '--topo-order', '--stdin'], { input: `${range}\n`, signal }))
    .toString('utf8')
    .split('\n')
    .filter(Boolean)
  if (hashes.length > MAX_COMMITS) refuse(`Hay más de ${MAX_COMMITS} commits por subir: no los puedo mostrar todos. Súbelos tú.`)
  if (hashes.length === 0) return { commits: [], files: [] }
  const input = hashes.map((each) => `${each}\n`).join('')
  const log = await git(project, ['-c', 'i18n.logOutputEncoding=utf-8', 'rev-list', '--no-walk=unsorted', '--no-commit-header', '--format=%H%x00%s%x00', '--stdin'], {
    input,
    signal,
  })
  const fields = log.toString('utf8').split('\u0000')
  const commits = hashes.map((_, index) => ({
    hash: (fields[index * 2] ?? '').trim(),
    asunto: clip(fields[index * 2 + 1] ?? '', 500),
  }))
  // En un merge, `-c` da lo que no viene tal cual de ningún padre: lo demás ya se lista con su commit.
  const touched = await git(
    project,
    ['diff-tree', '--stdin', '-r', '--root', '-c', '--name-only', '--no-commit-id', '--no-renames', '--ignore-submodules=none', '-z'],
    { input, signal },
  )
  return { commits, files: [...new Set(nulList(touched))].sort() }
}

export async function proposePush(context: RepoContext, job: Job, options: PushOptions): Promise<Outcome> {
  const { order, signal } = job
  const { git, access, local, sha256 } = context
  const { project, head, branch, url, current, known } = await inspect(context, job, options, signal)
  if (current === head) return done('hecha', `No hay nada que subir: origin ya tiene la rama ${branch} al día.`)
  const { commits, files } = await outgoing(context, project, head, known, signal)
  if (files.length > 2000) refuse(TOO_BIG)
  const check = await access.checker(project)
  for (const file of files) {
    const found = check(`${project}/${file}`, 'leer')
    if (!found.allowed) refuse(`Un commit por subir incluye «${file}», que está protegido: no subo nada. ${found.reason}`)
  }
  // Sin el hook de LFS subirían los punteros sin su contenido.
  if (files.length > 0) await rejectFiltered(git, project, files, signal)
  const unsaved = await git(project, ['status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=all'], { signal })
  const preview = pushSchema.parse({
    proyecto: basename(project),
    carpeta: project,
    url,
    rama: branch,
    commit: head,
    remoto: current,
    commits,
    archivos: files,
    avisos: [
      ...(current === null ? [`La rama ${branch} es nueva en el remoto: se crea.`] : []),
      ...(unsaved.length > 0 ? ['Hay cambios sin commit: esos no suben.'] : []),
    ],
  })
  if (previewTooBig(preview)) refuse(TOO_BIG)
  signal.throwIfAborted()
  await rememberProposal(local, order.id, PUSH_ACTION, preview, sha256)
  await job.requestApproval({ action: PUSH_ACTION, preview })
  return { kind: 'espera_aprobacion' }
}

async function verify(context: RepoContext, job: Job, options: PushOptions, content: unknown, signal: AbortSignal) {
  const parsed = pushSchema.safeParse(content)
  if (!parsed.success) refuse('La aprobación no tiene la forma esperada: no se hace nada.')
  const preview = parsed.data
  await requireProposed(context, job, PUSH_ACTION, content)
  const now = await inspect(context, job, options, signal, preview.url)
  const same =
    fold(now.project) === fold(preview.carpeta) &&
    now.branch === preview.rama &&
    now.head === preview.commit &&
    now.current === preview.remoto
  if (!same) refuse(PROJECT_CHANGED)
  return { project: now.project, preview }
}

async function push(
  context: RepoContext, checked: Awaited<ReturnType<typeof verify>>, options: PushOptions, signal: AbortSignal,
): Promise<Outcome> {
  const { project, preview } = checked
  const { url, rama, commit, remoto } = preview
  const ref = `refs/heads/${rama}`
  const pushed = done('hecha', `Subí ${commit.slice(0, 7)} a origin, rama ${rama}.`)
  signal.throwIfAborted()
  try {
    const flags = ['--no-verify', '--no-follow-tags', '--no-signed', '--recurse-submodules=no']
    await network(context, project, options, ['push', ...flags, '--', url, `${commit}:${ref}`], signal)
  } catch {
    // Falló o se cortó: manda lo que diga el remoto. No se reintenta.
    let found: string | null
    try {
      found = (await remoteRefs(context, project, url, options)).refs.get(ref) ?? null
    } catch {
      throw new Error('No se sabe si el push llegó al remoto.')
    }
    if (found === remoto) return done('fallida', 'El push no subió: el remoto sigue como estaba. Revisa tu acceso y vuelve a pedirlo.')
    if (found !== commit) throw new Error('No se sabe si el push llegó al remoto.')
  }
  try {
    // Como haría `git push origin`: la referencia local del remoto queda al día.
    await context.git(project, ['update-ref', '--no-deref', `refs/remotes/origin/${rama}`, commit])
  } catch {
    // Es solo un apunte local.
  }
  return pushed
}

export const runPush = (
  context: RepoContext, job: Job, approval: Job['approvals'][number], options: PushOptions,
): Promise<Outcome> =>
  runApproved(
    job,
    approval,
    PUSH_ACTION,
    (content, signal) => verify(context, job, options, content, signal),
    (checked, signal) => push(context, checked, options, signal),
  )
