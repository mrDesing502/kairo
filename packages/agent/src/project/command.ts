/** `/ejecutar`: Kairo propone el programa exacto y, con el «sí», lo lanza sin consola. Claude no interviene. */
import { canonical, parseWorkRequest, payloadHash } from '@kairo/core'
import { basename } from 'node:path'
import { z } from 'zod'
import { ENV_NAMES } from '../config/env.js'
import type { Job, Outcome } from '../worker/worker.js'
import { previewTooBig } from './changes.js'
import { requireCommandYes } from './command-approval.js'
import { launch, type Finished } from './launch.js'
import { saveOutput } from './output.js'
import { findProgram, searchFolders } from './program.js'
import { findProject } from './project.js'
import { rememberProposal } from './proposals.js'
import { refuse } from './refused.js'
import { done, PROJECT_CHANGED, requireProposed, runApproved, type RepoContext } from './repo.js'
import { describeScripts } from './scripts.js'

export const COMMAND_ACTION = 'ejecutar-comando'
export const COMMAND_TIMEOUT_MS = 30 * 60 * 1000

export type CommandContext = RepoContext & {
  /** La de `--datos`, donde queda la salida. */
  dataFolder: string
  timeoutMs: number
}

export const commandSchema = z.strictObject({
  proyecto: z.string().min(1).max(300),
  carpeta: z.string().min(1).max(4096),
  programa: z.string().min(1).max(4096),
  argumentos: z.array(z.string()).max(500),
  comando: z.string().min(1).max(4000),
  guiones: z.array(z.strictObject({ nombre: z.string(), texto: z.string() })).max(20),
  avisos: z.array(z.string()).max(20),
})

const FIXED_WARNINGS = [
  'El comando tiene tus permisos en este equipo: puede cambiar archivos o usar la red.',
  'Se ejecuta con los archivos como estén en ese momento.',
]
const TOO_BIG = 'El comando y sus guiones son demasiado grandes para aprobarlos (más de 512 KB).'

/** Lo de Kairo, git, Claude y el `npm run` que lo arrancó no llega al programa. */
const PRIVATE_ENV = /^(GIT_|SUPABASE_|N8N_|ANTHROPIC_|CLAUDE|KAIRO_|npm_|INIT_CWD$)/i

function commandEnv(folders: string[]) {
  const windows = process.platform === 'win32'
  // Así `cmd.exe`, dentro de un guion de npm, no busca primero en la carpeta del proyecto.
  const forced: Record<string, string> = windows ? { NoDefaultCurrentDirectoryInExePath: '1' } : {}
  const hidden = new Set(['PATH', 'NO_COLOR', ...ENV_NAMES, ...Object.keys(forced)].map((name) => name.toUpperCase()))
  const inherited = Object.entries(process.env).filter(([name]) => !PRIVATE_ENV.test(name) && !hidden.has(name.toUpperCase()))
  return { ...Object.fromEntries(inherited), ...forced, PATH: folders.join(windows ? ';' : ':'), NO_COLOR: '1' }
}

/** La vista previa tal como saldría ahora, desde la orden y lo que hay en este equipo. */
async function build({ access }: CommandContext, job: Job) {
  const request = parseWorkRequest(job.order.request)
  if (request.kind !== 'ejecutar') refuse('La orden no pide un comando: no se ejecuta nada.')
  const project = await findProject(access, job.order.project)
  const check = await access.checker(project)
  if (!check(project, 'escribir').allowed) refuse('En esa carpeta no se escribe, así que tampoco se ejecutan comandos.')
  const [name = '', ...args] = request.args
  const folders = searchFolders(process.env.PATH ?? '', project)
  const { programa, inicio } = findProgram(name, folders, project)
  const { guiones, avisos } = describeScripts(name, args, project, check)
  if (inicio.length + args.length > 500) refuse(TOO_BIG)
  const preview = commandSchema.parse({
    proyecto: basename(project),
    carpeta: project,
    programa,
    argumentos: [...inicio, ...args],
    comando: job.order.request.trim().replace(/^\/ejecutar\s+/i, ''),
    guiones,
    avisos: [...FIXED_WARNINGS, ...avisos],
  })
  if (previewTooBig(preview)) refuse(TOO_BIG)
  return { preview, folders }
}

export async function proposeCommand(context: CommandContext, job: Job): Promise<Outcome> {
  const { preview } = await build(context, job)
  job.signal.throwIfAborted()
  await rememberProposal(context.local, job.order.id, COMMAND_ACTION, preview, context.sha256)
  await job.requestApproval({ action: COMMAND_ACTION, preview })
  return { kind: 'espera_aprobacion' }
}

/** Que la persona dijo «sí» a esto y que sigue siendo lo que se lanzaría ahora. */
async function verify(context: CommandContext, job: Job, approval: Job['approvals'][number], content: unknown) {
  const parsed = commandSchema.safeParse(content)
  if (!parsed.success) refuse('La aprobación no tiene la forma esperada: no se ejecuta nada.')
  await requireProposed(context, job, COMMAND_ACTION, content)
  const hash = payloadHash(COMMAND_ACTION, content, context.sha256)
  await requireCommandYes(context.local, { approvalId: approval.id, orderId: job.order.id, hash }, approval.proof ?? null)
  const now = await build(context, job)
  if (canonical(now.preview) !== canonical(parsed.data)) refuse(PROJECT_CHANGED)
  return now
}

const STATE: Record<Finished['reason'], string> = {
  fin: 'terminó',
  tiempo: 'superó el tiempo máximo y se detuvo',
  abortado: 'se detuvo antes de terminar',
  no_inicio: 'no se pudo iniciar',
}

async function execute(context: CommandContext, job: Job, checked: Awaited<ReturnType<typeof build>>, signal: AbortSignal) {
  const { preview, folders } = checked
  signal.throwIfAborted()
  const finished = await launch({
    program: preview.programa,
    args: preview.argumentos,
    cwd: preview.carpeta,
    env: commandEnv(folders),
    signal,
    timeoutMs: context.timeoutMs,
  })
  const { reason, code, output, cut } = finished
  const header = [
    `Comando: ${preview.comando}`,
    `Carpeta: ${preview.carpeta}`,
    `Código de salida: ${code ?? 'ninguno'}`,
    `Estado: ${STATE[reason]}`,
    ...(cut ? ['Aviso: se cortó el comienzo; quedan los últimos 2 MB.'] : []),
  ].join('\n')
  const saved = saveOutput(context.dataFolder, job.order.id, header, output)
  // Pudo quedar a medias: el ejecutor la deja por revisar y no se repite sola.
  if (reason === 'abortado' || signal.aborted) throw new Error('Comando detenido')

  const ok = reason === 'fin' && code === 0
  const why =
    reason === 'tiempo'
      ? ' Superó el tiempo máximo y lo detuve.'
      : reason === 'no_inicio'
        ? ' No se pudo iniciar el programa.'
        : ''
  // Nunca la salida ni un fragmento: el resultado sube a la nube.
  const where = saved
    ? ` Mira la salida con /salida ${job.order.id.slice(0, 8)} en el equipo que lo ejecutó.`
    : ' La salida no se pudo guardar en ese equipo.'
  return done(ok ? 'hecha' : 'fallida', `El comando terminó ${ok ? 'bien' : 'mal'}.${why}${where}`)
}

export const runCommand = (context: CommandContext, job: Job, approval: Job['approvals'][number]): Promise<Outcome> =>
  runApproved(
    job,
    approval,
    COMMAND_ACTION,
    (content) => verify(context, job, approval, content),
    (checked, signal) => execute(context, job, checked, signal),
  )
