import { payloadHash, type Approval, type Order } from '@kairo/core'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Job, Outcome } from '../worker/worker.js'
import type { HistoryEntry } from '../store/history.js'
import { commandProof, deriveCommandKey, rememberYes, saveCommandKey } from '../project/command-approval.js'
import { rememberProposal } from '../project/proposals.js'
import { rememberRequest } from '../project/requests.js'
import { createSessionKey, deriveSessionKey, sessionProof, type SessionKey } from '../project/session-key.js'
import type { ClaudeOptions, ClaudeResult } from './runner.js'
import { createProjectWork } from './work.js'
import { hasTestScript, isApprovedProject } from '../project/flow-support.js'
import { claudeFailed, grantOpus } from '../project/opus.js'

let base: string
let projects: string
let project: string
let temp: string
let gitEnv: Record<string, string>
let values: Map<string, string>
let history: HistoryEntry[]

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const local = { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } })

function put(root: string, path: string, content: string | Uint8Array) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}
const read = (path: string) => readFileSync(join(project, path), 'utf8')

function configure(autocrlf: boolean) {
  writeFileSync(gitEnv.GIT_CONFIG_GLOBAL ?? '', `[user]\n name = Prueba\n email = p@example.com\n[core]\n autocrlf = ${autocrlf}\n`)
}

function createRepo(files: Record<string, string>) {
  mkdirSync(project, { recursive: true })
  git(project, 'init', '-q', '-b', 'main')
  for (const [path, content] of Object.entries(files)) put(project, path, content)
  git(project, 'add', '-A')
  git(project, 'commit', '-q', '-m', 'inicio')
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-obra-')))
  projects = join(base, 'proyectos')
  project = join(projects, 'juguete')
  temp = join(base, 'temporal')
  mkdirSync(temp, { recursive: true })
  mkdirSync(projects, { recursive: true })
  gitEnv = { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  configure(false)
  values = new Map([['carpetas', JSON.stringify([projects])]])
  history = []
  asked.clear()
})
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('Falta')
  return value
}

/** Un Claude falso: solo puede actuar pasando por el permiso de cada herramienta, como el real. */
type Hands = {
  use(tool: string, input: Record<string, unknown>): { allow: boolean; input?: Record<string, unknown> }
  write(path: string, content: string): boolean
  remove(path: string): void
  read(path: string): string | null
  search(texto: string): Promise<string>
  root: string
}

function fakeClaude(act: (hands: Hands) => Promise<void> | void, reply: ClaudeResult = { ok: true, text: 'Listo.' }) {
  const seen: ClaudeOptions[] = []
  const run = async (opts: ClaudeOptions): Promise<ClaudeResult> => {
    seen.push(opts)
    const root = present(/La copia está en: (.+)/.exec(opts.system)?.[1]).trim()
    const tools = present(opts.tools)
    const use: Hands['use'] = (tool, input) => {
      const permission = present(tools.authorize)(tool, input)
      return permission.allow ? { allow: true, input: permission.input } : { allow: false }
    }
    await act({
      root,
      use,
      write(path, content) {
        const done = use('Write', { file_path: path, content })
        if (done.allow) put(String(done.input?.file_path), '', content)
        return done.allow
      },
      // Claude no borra con sus herramientas; sirve para probar un diff con borrados.
      remove: (path) => rmSync(join(root, path)),
      read(path) {
        const done = use('Read', { file_path: path })
        return done.allow ? readFileSync(String(done.input?.file_path), 'utf8') : null
      },
      search: (texto) => present(tools.own?.find((tool) => tool.name === 'buscar')).run({ texto }),
    })
    return reply
  }
  return { run, seen }
}

/** Un archivo del sistema: en Linux y Mac, `C:\` es solo un nombre raro dentro de la copia. */
const OUTSIDE = process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/passwd'

const order = (patch: Partial<Order> = {}): Order => ({
  id: '11111111-1111-4111-8111-111111111111',
  type: 'trabajo',
  request: 'cambia el saludo',
  project: 'juguete',
  status: 'en_curso',
  device: 'pc',
  effectStarted: false,
  notBefore: null,
  result: null,
  createdAt: '2026-12-28T00:00:00.000Z',
  ...patch,
} as Order)

function job(approvals: Approval[] = [], patch: Partial<Order> = {}, signal = new AbortController().signal) {
  const asked: { action: string; preview: Record<string, unknown> }[] = []
  const used: string[] = []
  const value: Job = {
    order: order(patch),
    approvals,
    signal,
    async requestApproval(request) {
      // La copia ya no existe cuando se pide permiso.
      expect(copies()).toEqual([])
      asked.push(structuredClone(request) as (typeof asked)[number])
      return 'a1'
    },
    async withApproval(approval, _action, preview, effect) {
      used.push(approval.id)
      return effect(structuredClone(preview), signal)
    },
  }
  return { value, asked, used }
}

const approved = (preview: unknown, action = 'aplicar-cambios'): Approval =>
  ({ id: 'a1', orderId: order().id, action, preview, payloadHash: 'x', status: 'aprobada' }) as unknown as Approval

const copies = () => {
  const folder = join(temp, 'kairo-trabajo')
  return existsSync(folder) ? readdirSync(folder) : []
}

const work = (run: (opts: ClaudeOptions) => Promise<ClaudeResult>, sessionKey?: SessionKey) =>
  requested(createProjectWork({
    local, sha256, dataFolder: join(base, 'datos'), history: { add: (entry) => void history.push(entry) }, run, tempDir: temp, gitEnv,
    sessionKey,
  }))

const asked = new Set<string>()
/** La persona vuelve a pedir lo mismo: cada petición vale para una sola preparación. */
const askAgain = () => asked.clear()
async function askOnce(order: Order) {
  const key = JSON.stringify([order.id, order.project, order.request])
  if (asked.has(key)) return
  asked.add(key)
  await rememberRequest(local, order, sha256)
}

/** Como si cada orden se hubiera pedido en este equipo, que es como llega de la CLI. */
const requested = (real: ReturnType<typeof createProjectWork>): ReturnType<typeof createProjectWork> => ({
  ...real,
  async execute(job) {
    await askOnce(job.order)
    return real.execute(job)
  },
})

/** El ejecutor sin ninguna anotación previa: lo que llega solo de la nube. */
const bare = (run: (opts: ClaudeOptions) => Promise<ClaudeResult>, extraEnv: Record<string, string> = {}) =>
  createProjectWork({
    local, sha256, dataFolder: join(base, 'datos'), history: { add: (entry) => void history.push(entry) }, run, tempDir: temp,
    gitEnv: { ...gitEnv, ...extraEnv },
  })

/** El «sí» dado en este equipo, como lo anota `/aprobar`. */
const yes = (preview: unknown, action = 'aplicar-cambios') =>
  rememberYes(local, { approvalId: 'a1', orderId: order().id, hash: payloadHash(action, preview, sha256) })

/** Todo lo del proyecto, incluido `.git`, menos las marcas de tiempo. */
function snapshot(dir = project): Record<string, string> {
  const all: Record<string, string> = {}
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    all[relative(dir, path)] = readFileSync(path).toString('base64')
  }
  return all
}

async function propose(act: (hands: Hands) => Promise<void> | void, patch: Partial<Order> = {}) {
  const claude = fakeClaude(act)
  const first = job([], patch)
  const outcome = await work(claude.run).execute(first.value)
  return { outcome, preview: first.asked[0]?.preview, claude }
}

/** Con `forged`, como si este equipo hubiera propuesto justo eso: así se prueban las comprobaciones del diff. */
async function apply(preview: unknown, patch: Partial<Order> = {}, action = 'aplicar-cambios', forged = false) {
  if (forged) await rememberProposal(local, order().id, action, preview, sha256)
  await yes(preview, action)
  const second = job([approved(preview, action)], patch)
  const outcome = await work(async () => {
    throw new Error('Al aplicar no se llama a Claude.')
  }).execute(second.value)
  return { outcome, used: second.used }
}

const failed = (outcome: Outcome) => {
  expect(outcome).toMatchObject({ kind: 'terminada', status: 'fallida' })
  return outcome.kind === 'terminada' ? (outcome.result ?? '') : ''
}

describe('pedir: copia, Claude y diff', { timeout: 60_000 }, () => {
  it('pide una aprobación con el diff completo y sin tocar el proyecto', async () => {
    createRepo({ 'saludo.txt': 'hola\n' })
    const before = snapshot()
    const { outcome, preview, claude } = await propose((hands) => {
      expect(hands.read('saludo.txt')).toBe('hola\n')
      hands.write('saludo.txt', 'buenas\n')
    })
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(preview).toMatchObject({
      proyecto: 'juguete', carpeta: project, base: git(project, 'rev-parse', 'HEAD').trim(),
      archivos: ['saludo.txt'], resumen: 'Listo.', avisos: [],
    })
    expect(preview?.diff).toContain('-hola\n+buenas\n')
    expect(snapshot()).toEqual(before)
    expect(claude.seen[0]).toMatchObject({ model: 'sonnet', maxTurns: 60, tools: { builtin: ['Read', 'Edit', 'Write'] } })
    expect(copies()).toEqual([])
  })

  it('el pedido no puede usar @ para meter archivos', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const claude = fakeClaude(() => {})
    await work(claude.run).execute(job([], { request: 'mira @C:\\Windows\\win.ini' }).value)
    expect(claude.seen[0]?.prompt).not.toContain('@')
  })

  it('avisa de los cambios sin guardar y de lo que descarta .gitignore', async () => {
    createRepo({ 'a.txt': 'a\n', '.gitignore': '*.log\n' })
    put(project, 'sin-guardar.txt', 'x')
    const { preview } = await propose((hands) => {
      hands.write('a.txt', 'b\n')
      hands.write('salida.log', 'x\n')
    })
    expect(preview?.avisos).toEqual([expect.stringContaining('1 archivo'), expect.stringContaining('salida.log')])
    expect(preview?.diff).not.toContain('salida.log')
  })

  it('sin cambios termina hecha con el texto de Claude y sin pedir permiso', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { outcome, preview } = await propose(() => {})
    expect(outcome).toEqual({ kind: 'terminada', status: 'hecha', result: 'Listo.' })
    expect(preview).toBeUndefined()
  })

  it.each<[string, Partial<Order>, RegExp]>([
    ['otro tipo de orden', { type: 'correo' }, /todavía/],
    ['sin proyecto', { project: null }, /@proyecto/],
    ['ninguno con ese nombre', { project: 'nada' }, /carpeta aprobada/],
    ['una ruta', { project: '..' }, /nombre/],
    ['una ruta completa', { project: 'C:\\Windows' }, /nombre/],
  ])('%s: falla con un mensaje claro', async (_name, patch, message) => {
    createRepo({ 'a.txt': 'a\n' })
    const claude = fakeClaude(() => {})
    expect(failed(await work(claude.run).execute(job([], patch).value))).toMatch(message)
    expect(claude.seen).toEqual([])
  })

  it('el nombre no distingue mayúsculas, y dos candidatos se rechazan', async () => {
    createRepo({ 'a.txt': 'a\n' })
    expect((await propose(() => {}, { project: 'JUGUETE' })).outcome).toMatchObject({ status: 'hecha' })
    const other = join(base, 'otros')
    mkdirSync(join(other, 'juguete'), { recursive: true })
    values.set('carpetas', JSON.stringify([projects, other]))
    expect(failed((await propose(() => {})).outcome)).toMatch(/más de una/)
  })

  it('sin git, sin commits o dentro de otro repositorio se rechaza', async () => {
    mkdirSync(project, { recursive: true })
    expect(failed((await propose(() => {})).outcome)).toMatch(/git/)
    git(project, 'init', '-q')
    askAgain()
    expect(failed((await propose(() => {})).outcome)).toMatch(/commit/)
    mkdirSync(join(project, 'dentro'))
    values.set('carpetas', JSON.stringify([project]))
    expect(failed((await propose(() => {}, { project: 'dentro' })).outcome)).toMatch(/git/)
  })

  it.each<[string, (hands: Hands) => void, RegExp]>([
    ['binario', (hands) => void writeFileSync(join(hands.root, 'a.bin'), Buffer.from([0, 1, 2])), /binario/],
    ['no es UTF-8', (hands) => void writeFileSync(join(hands.root, 'latin.txt'), Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])), /UTF-8/],
    ['demasiado grande', (hands) => void hands.write('grande.txt', 'linea de relleno\n'.repeat(40_000)), /512 KB/],
  ])('diff %s: se rechaza sin pedir permiso', async (_name, act, message) => {
    createRepo({ 'a.txt': 'a\n' })
    const { outcome, preview } = await propose(act)
    expect(failed(outcome)).toMatch(message)
    expect(preview).toBeUndefined()
    expect(copies()).toEqual([])
  })

  it('admite cientos de archivos con nombres largos y rechaza los que usan un filtro de git', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const many = await propose((hands) => {
      for (let n = 0; n < 250; n += 1) hands.write(`${'nombre-largo-'.repeat(10)}${n}.txt`, 'x\n')
    })
    expect(many.outcome).toEqual({ kind: 'espera_aprobacion' })
    put(project, '.gitattributes', '*.dat filter=raro\n')
    git(project, 'add', '-A')
    git(project, 'commit', '-q', '-m', 'atributos')
    askAgain()
    expect(failed((await propose((hands) => void hands.write('x.dat', 'x\n'))).outcome)).toMatch(/filtro/)
    // 250 escrituras con sus comprobaciones pasan de los 5 s por defecto.
  }, 30_000)

  it('leer fuera de la copia o un .env queda rechazado y anotado, y buscar no lo saca', async () => {
    createRepo({ 'a.txt': 'CLAVE pública\n', '.env': 'CLAVE=secreta\n', 'sub/.env.local': 'CLAVE=otra\n' })
    let found = ''
    await propose(async (hands) => {
      expect(hands.read(OUTSIDE)).toBeNull()
      expect(hands.read('.env')).toBeNull()
      expect(hands.read(join(project, 'a.txt'))).toBeNull()
      expect(hands.read('..\\..\\x')).toBeNull()
      expect(hands.write('.git/hooks/pre-commit', 'x')).toBe(false)
      expect(hands.use('Bash', { command: 'dir' }).allow).toBe(false)
      expect(hands.use('Read', { path: 'a.txt' }).allow).toBe(false)
      expect(hands.use('Read', { file_path: 'a.txt', otra: 1 }).allow).toBe(false)
      expect(hands.use('mcp__kairo__buscar', {}).allow).toBe(false)
      expect(hands.use('mcp__kairo__buscar', { texto: 'CLAVE' }).allow).toBe(true)
      found = await hands.search('clave')
    })
    expect(found).toContain('a.txt:1: CLAVE pública')
    expect(found).not.toMatch(/secreta|otra|\.env/)
    const denied = history.filter((entry) => entry.action === 'acceso-negado')
    expect(denied.map((entry) => entry.target)).toEqual(expect.arrayContaining([OUTSIDE, '.env', 'Bash']))
    expect(JSON.stringify(history)).not.toContain('secreta')
  })

  it('buscar encuentra por nombre y toma el texto al pie de la letra', async () => {
    createRepo({ 'carpeta/informe.md': 'a.c\nabc\n' })
    await propose(async (hands) => {
      expect(await hands.search('informe')).toContain('informe.md')
      const found = await hands.search('a.c')
      expect(found).toContain(':1: a.c')
      expect(found).not.toContain(':2:')
      expect(await hands.search('no está')).toBe('Sin resultados.')
    })
  })

  it('no ejecuta los hooks ni la configuración local del proyecto', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const mark = join(base, 'ejecutado').replaceAll('\\', '/')
    const script = `#!/bin/sh\necho x > "${mark}"\n`
    for (const hook of ['post-checkout', 'pre-commit', 'post-index-change']) put(project, `.git/hooks/${hook}`, script)
    git(project, 'config', 'core.fsmonitor', `sh -c 'echo x > "${mark}"'`)
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    await apply(preview)
    expect(existsSync(mark)).toBe(false)
    expect(read('a.txt')).toBe('b\n')
  })

  it('las variables GIT_ heredadas no desvían a otro repositorio', async () => {
    createRepo({ 'a.txt': 'a\n' })
    process.env.GIT_DIR = join(base, 'no-existe')
    try {
      expect((await propose((hands) => void hands.write('a.txt', 'b\n'))).outcome).toEqual({ kind: 'espera_aprobacion' })
    } finally {
      delete process.env.GIT_DIR
    }
  })

  it.each<[string, ClaudeResult, unknown]>([
    ['límite', { ok: false, reason: 'limite', detail: 'd' }, { kind: 'reintentar', delaySeconds: 1800 }],
    ['sin sesión', { ok: false, reason: 'sin_sesion', detail: 'Entra.' }, { kind: 'terminada', status: 'fallida', result: 'Entra.' }],
    ['error', { ok: false, reason: 'error', detail: 'Falló.' }, { kind: 'terminada', status: 'fallida', result: 'Falló.' }],
  ])('%s de Claude', async (_name, reply, outcome) => {
    createRepo({ 'a.txt': 'a\n' })
    const claude = fakeClaude((hands) => void hands.write('a.txt', 'b\n'), reply)
    const first = job()
    expect(await work(claude.run).execute(first.value)).toEqual(outcome)
    expect(first.asked).toEqual([])
    expect(copies()).toEqual([])
  })

  it('cancelado o abortado: borra la copia y deja decidir al ejecutor', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const controller = new AbortController()
    const claude = fakeClaude(() => controller.abort(), { ok: false, reason: 'cancelado', detail: 'c' })
    await expect(work(claude.run).execute(job([], {}, controller.signal).value)).rejects.toThrow()
    expect(copies()).toEqual([])
  })
})

describe('aplicar', { timeout: 60_000 }, () => {
  it.each([true, false])('aplica sin commit, con autocrlf=%s, archivos CRLF y LF, nuevos, borrados y nombres raros', async (autocrlf) => {
    configure(false)
    createRepo({ 'windows.txt': 'uno\r\ndos\r\n', 'unix.txt': 'uno\ndos\n', 'borrar.txt': 'adiós\n', 'con espacio/año ñ.txt': 'a\n' })
    configure(autocrlf)
    const head = git(project, 'rev-parse', 'HEAD')
    const { preview } = await propose((hands) => {
      hands.write('windows.txt', 'uno\r\ntres\r\n')
      hands.write('unix.txt', autocrlf ? 'uno\r\ntres\r\n' : 'uno\ntres\n')
      hands.write('con espacio/año ñ.txt', 'b\n')
      hands.write('nuevo archivo é.txt', 'nuevo\n')
      hands.remove('borrar.txt')
    })
    expect(preview?.diff).toContain('año ñ.txt')
    const { outcome, used } = await apply(preview)
    expect(outcome).toMatchObject({ kind: 'terminada', status: 'hecha', result: expect.stringContaining('sin commit') })
    expect(used).toEqual(['a1'])
    expect(read('windows.txt')).toBe('uno\r\ntres\r\n')
    expect(read('unix.txt').replaceAll('\r\n', '\n')).toBe('uno\ntres\n')
    expect(read('con espacio/año ñ.txt').trim()).toBe('b')
    expect(read('nuevo archivo é.txt').trim()).toBe('nuevo')
    expect(existsSync(join(project, 'borrar.txt'))).toBe(false)
    expect(git(project, 'rev-parse', 'HEAD')).toBe(head)
    expect(git(project, 'diff', '--cached', '--name-only')).toBe('')
  })

  it('conserva lo que la persona tenía sin guardar', async () => {
    createRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    put(project, 'b.txt', 'mío\n')
    const { preview } = await propose((hands) => void hands.write('a.txt', 'A\n'))
    await apply(preview)
    expect([read('a.txt'), read('b.txt')]).toEqual(['A\n', 'mío\n'])
  })

  it('si el proyecto cambió y el diff no encaja, avisa y no toca nada ni gasta la aprobación', async () => {
    createRepo({ 'a.txt': 'a\n', 'b.txt': 'b\n' })
    const { preview } = await propose((hands) => {
      hands.write('a.txt', 'A\n')
      hands.write('b.txt', 'B\n')
    })
    put(project, 'b.txt', 'otra cosa\n')
    const before = snapshot()
    const { outcome, used } = await apply(preview)
    expect(failed(outcome)).toMatch(/cambió/)
    expect(used).toEqual([])
    expect(snapshot()).toEqual(before)
  })

  const patch = (path: string, extra = 'new file mode 100644\n') =>
    `diff --git a/${path} b/${path}\n${extra}--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`

  it.each<[string, string]>([
    ['sube de carpeta', patch('../fuera.txt')],
    ['ruta absoluta', patch('C:/Windows/kairo.txt')],
    ['hook de git', patch('.git/hooks/x')],
    ['un .env', patch('.env')],
    ['enlace simbólico', patch('enlace', 'new file mode 120000\n')],
    ['dentro del vault', patch('vault/nota.md')],
    ['cambio de modo', 'diff --git a/a.txt b/a.txt\nold mode 100644\nnew mode 100755\n'],
    ['renombrado', 'diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\nrename to b.txt\n'],
    ['no es un diff', 'hola\n'],
  ])('diff manipulado (%s): se rechaza sin tocar nada', async (_name, diff) => {
    createRepo({ 'a.txt': 'a\n', 'vault/x.md': 'x\n' })
    values.set('vault', join(project, 'vault'))
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    const before = snapshot()
    const { outcome, used } = await apply({ ...preview, diff }, {}, 'aplicar-cambios', true)
    // Se rechaza por el diff, no porque falte la propuesta.
    expect(failed(outcome)).not.toMatch(/no propuso/)
    expect(used).toEqual([])
    expect(snapshot()).toEqual(before)
    expect(existsSync(join(base, 'proyectos', 'fuera.txt'))).toBe(false)
  })

  it('no escribe a través de un enlace del proyecto', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('sub/nuevo.txt', 'x\n'))
    mkdirSync(join(base, 'afuera'))
    symlinkSync(join(base, 'afuera'), join(project, 'sub'), 'junction')
    const { outcome, used } = await apply(preview)
    failed(outcome)
    expect(used).toEqual([])
    expect(readdirSync(join(base, 'afuera'))).toEqual([])
  })

  it('una acción desconocida, un preview raro o una carpeta ya sin aprobar no ejecutan nada', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    for (const attempt of [
      () => apply(preview, {}, 'borrar-todo'),
      () => apply(preview, {}, 'constructor'),
      () => apply({ ...preview, extra: 1 }),
      () => apply({ ...preview, base: '0'.repeat(40) }, {}, 'aplicar-cambios', true),
      () => apply(preview, { project: 'otro' }),
    ]) {
      const { outcome, used } = await attempt()
      failed(outcome)
      expect(used).toEqual([])
    }
    values.set('carpetas', '[]')
    failed((await apply(preview)).outcome)
    expect(read('a.txt')).toBe('a\n')
  })

  it('las aprobaciones usadas se saltan y se vuelve a preparar el cambio', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const claude = fakeClaude((hands) => void hands.write('a.txt', 'b\n'))
    const again = job([{ ...approved({}), status: 'usada' }])
    expect(await work(claude.run).execute(again.value)).toEqual({ kind: 'espera_aprobacion' })
    expect(again.used).toEqual([])
  })
})

describe('lo que se aprueba tiene que venir de este equipo', () => {
  it('una aprobación que nunca se propuso aquí, o distinta de la propuesta, no se aplica', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    const forged = { ...preview, diff: String(preview?.diff).replace('+b', '+malo') }
    for (const content of [forged, { ...preview, resumen: 'otro' }]) {
      const { outcome, used } = await apply(content)
      expect(failed(outcome)).toMatch(/no propuso/)
      expect(used).toEqual([])
    }
    values.delete('propuestas')
    expect(failed((await apply(preview)).outcome)).toMatch(/no propuso/)
    values.set('propuestas', '{dañado')
    expect(failed((await apply(preview)).outcome)).toMatch(/no propuso/)
    expect(read('a.txt')).toBe('a\n')
  })

  it('también dentro del efecto se exige lo propuesto', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    await yes(preview)
    const value = job([approved(preview)])
    value.value.withApproval = async (_approval, _action, content, effect) => {
      values.delete('propuestas')
      return effect(structuredClone(content), value.value.signal)
    }
    expect(failed(await work(fakeClaude(() => {}).run).execute(value.value))).toMatch(/no propuso/)
    expect(read('a.txt')).toBe('a\n')
  })

  it('los archivos declarados tienen que ser los del diff', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    const { outcome, used } = await apply({ ...preview, archivos: ['otro.txt'] }, {}, 'aplicar-cambios', true)
    expect(failed(outcome)).toMatch(/lista de archivos/)
    expect(used).toEqual([])
    expect(read('a.txt')).toBe('a\n')
  })
})

describe('quién dijo «sí» a un cambio', { timeout: 60_000 }, () => {
  /** Un cambio propuesto en este equipo, esperando un «sí». */
  async function proposed() {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    const hash = payloadHash('aplicar-cambios', preview, sha256)
    return { preview, hash }
  }

  /** La prueba que mandaría otro equipo con la clave escrita. */
  async function proofWith(phrase: string, hash: string, approvalId = 'a1', orderId = order().id) {
    return sessionProof(present(await deriveSessionKey(phrase)), { approvalId, orderId, hash })
  }

  async function attempt(preview: unknown, sessionKey?: SessionKey, proof: string | null = null, id = 'a1') {
    const value = job([{ ...approved(preview), id, proof }])
    const outcome = await work(async () => {
      throw new Error('Al aplicar no se llama a Claude.')
    }, sessionKey).execute(value.value)
    return { outcome, used: value.used }
  }

  /** No aplica ni gasta la aprobación. */
  async function rejected(result: Promise<Awaited<ReturnType<typeof attempt>>>) {
    const { outcome, used } = await result
    const reason = failed(outcome)
    expect(used).toEqual([])
    expect(read('a.txt')).toBe('a\n')
    return reason
  }

  async function applied(result: Promise<Awaited<ReturnType<typeof attempt>>>, id = 'a1') {
    const { outcome, used } = await result
    expect(outcome).toMatchObject({ status: 'hecha' })
    expect(used).toEqual([id])
    expect(read('a.txt')).toBe('b\n')
  }

  it('un «sí» que solo está en la nube no aplica ni gasta la aprobación, con o sin clave de sesión', async () => {
    const { preview } = await proposed()
    expect(await rejected(attempt(preview))).toMatch(/no se aprobó en este equipo/)
    expect(await rejected(attempt(preview, createSessionKey()))).toMatch(/no se aprobó en este equipo/)
  })

  it('con el «sí» local se aplica, también tras reiniciar (otra clave de sesión)', async () => {
    const { preview } = await proposed()
    await yes(preview)
    await applied(attempt(preview, createSessionKey()))
  })

  it('un «sí» local a otro contenido no vale', async () => {
    const { preview } = await proposed()
    await yes({ ...preview, resumen: 'otro' })
    await rejected(attempt(preview))
  })

  it('con la prueba de la clave de sesión se aplica', async () => {
    const { preview, hash } = await proposed()
    const sessionKey = createSessionKey()
    await applied(attempt(preview, sessionKey, await proofWith(sessionKey.phrase, hash)))
  })

  it.each<[string, (phrase: string, hash: string) => Promise<string>]>([
    ['de otra aprobación', (phrase, hash) => proofWith(phrase, hash, 'a2')],
    ['de otra orden', (phrase, hash) => proofWith(phrase, hash, 'a1', '22222222-2222-4222-8222-222222222222')],
    ['de otro contenido', (phrase) => proofWith(phrase, 'f'.repeat(64))],
    ['de otra sesión', (_phrase, hash) => proofWith(createSessionKey().phrase, hash)],
    ['de la clave de comandos', async (phrase, hash) => {
      await saveCommandKey(local, phrase)
      return commandProof(await deriveCommandKey(phrase), { approvalId: 'a1', orderId: order().id, hash })
    }],
    ['que no es hexadecimal', async () => 'no es una prueba'],
  ])('una prueba %s no aplica', async (_name, forge) => {
    const { preview, hash } = await proposed()
    const sessionKey = createSessionKey()
    const proof = await forge(sessionKey.phrase, hash)
    expect(await rejected(attempt(preview, sessionKey, proof))).toMatch(/no coincide.*reinici/i)
  })

  it('sin clave de sesión en este equipo, ninguna prueba vale', async () => {
    const { preview, hash } = await proposed()
    const proof = await proofWith(createSessionKey().phrase, hash)
    expect(await rejected(attempt(preview, undefined, proof))).toMatch(/no se aprobó en este equipo/)
  })

  it('tras 5 aprobaciones con una prueba mala se bloquea hasta reiniciar; el «sí» local sigue valiendo', async () => {
    const { preview, hash } = await proposed()
    const sessionKey = createSessionKey()
    const good = (id: string) => proofWith(sessionKey.phrase, hash, id)
    const bad = 'f'.repeat(64)
    for (let n = 1; n <= 4; n += 1) await rejected(attempt(preview, sessionKey, bad, `m${n}`))
    // La que ya falló no se prueba otra vez, aunque ahora traiga la buena, ni cuenta.
    expect(await rejected(attempt(preview, sessionKey, await good('m4'), 'm4'))).toMatch(/no coincide/)
    // Sin prueba no se cuenta.
    await rejected(attempt(preview, sessionKey, null, 'sin'))
    expect(await rejected(attempt(preview, sessionKey, bad, 'm5'))).toMatch(/no coincide/)
    expect(await rejected(attempt(preview, sessionKey, await good('a1')))).toMatch(/bloqueada/)
    await yes(preview)
    await applied(attempt(preview, sessionKey))
  })

  it('la clave de sesión no queda en el estado local, el historial ni el resultado', async () => {
    const { preview, hash } = await proposed()
    const sessionKey = createSessionKey()
    const wrong = await attempt(preview, sessionKey, 'f'.repeat(64), 'm1')
    const right = await attempt(preview, sessionKey, await proofWith(sessionKey.phrase, hash))
    const seen = JSON.stringify([[...values], history, wrong.outcome, right.outcome, preview])
    const derived = present(await deriveSessionKey(sessionKey.phrase)).toString('hex')
    for (const secret of [sessionKey.phrase, derived]) expect(seen).not.toContain(secret)
  })
})

describe('filtros del repositorio', () => {
  it.each(['config', 'include'])('un filtro propio del repositorio (%s) no se ejecuta ni al proponer ni al aplicar', async (where) => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    expect(preview).toBeDefined()
    // Sin confirmar: está en el proyecto real y no en la copia.
    put(project, '.gitattributes', '*.txt filter=x\n')
    const mark = join(base, 'testigo').replaceAll('\\', '/')
    const command = `sh -c 'echo x > "${mark}"; cat'`
    if (where === 'config') git(project, 'config', 'filter.x.clean', command)
    else {
      git(project, 'config', '-f', join(project, '.git', 'extra'), 'filter.x.clean', command)
      git(project, 'config', 'include.path', 'extra')
    }
    // Fecha distinta: `git status` tiene que volver a leerlo.
    const later = new Date(Date.now() + 60_000)
    utimesSync(join(project, 'a.txt'), later, later)

    // El testigo primero: es lo que de verdad importa.
    const applied = (await apply(preview)).outcome
    expect(existsSync(mark)).toBe(false)
    expect(failed(applied)).toMatch(/filtro/)
    const claude = fakeClaude((hands) => void hands.write('a.txt', 'c\n'))
    askAgain()
    expect(failed(await work(claude.run).execute(job().value))).toMatch(/filtro/)
    expect(claude.seen).toEqual([])
    expect(existsSync(mark)).toBe(false)
    expect(read('a.txt')).toBe('a\n')
  })
})

describe('datos de git en otro sitio', { timeout: 60_000 }, () => {
  /** El proyecto queda con un `.git` que apunta a un repositorio fuera de las carpetas aprobadas. */
  const moveGitOutside = () => {
    const outside = join(base, 'privado')
    renameSync(join(project, '.git'), outside)
    put(project, '.git', `gitdir: ${outside.replaceAll('\\', '/')}\n`)
  }

  it('Claude no llega a ver un repositorio que no se aprobó', async () => {
    createRepo({ 'a.txt': 'a\n' })
    moveGitOutside()
    const { outcome, preview, claude } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    expect(claude.seen).toEqual([])
    expect(preview).toBeUndefined()
    expect(failed(outcome)).toMatch(/fuera/)
    expect(copies()).toEqual([])
  })

  it('tampoco si solo los objetos son un enlace hacia otro repositorio', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const outside = join(base, 'privado')
    renameSync(join(project, '.git', 'objects'), outside)
    symlinkSync(outside, join(project, '.git', 'objects'), 'junction')
    const { outcome, claude } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    expect(claude.seen).toEqual([])
    expect(failed(outcome)).toMatch(/fuera/)
  })

  it('si pasa durante la espera, no se aplica', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const { preview } = await propose((hands) => void hands.write('a.txt', 'b\n'))
    moveGitOutside()
    const { outcome, used } = await apply(preview)
    expect(failed(outcome)).toMatch(/fuera/)
    expect(used).toEqual([])
    expect(read('a.txt')).toBe('a\n')
  })

  it('un worktree de un repositorio aprobado y uno superficial siguen valiendo', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const origin = join(projects, 'origen')
    renameSync(project, origin)
    git(origin, 'worktree', 'add', '-q', '-b', 'feature/w', project)
    const first = await propose((hands) => void hands.write('a.txt', 'b\n'))
    expect((await apply(first.preview)).outcome).toMatchObject({ status: 'hecha' })

    put(origin, 'c.txt', 'c\n')
    git(origin, 'add', '-A')
    git(origin, 'commit', '-q', '-m', 'dos')
    git(projects, 'clone', '-q', '--depth', '1', `file://${origin.replaceAll('\\', '/').replace(/^(?!\/)/, '/')}`, 'corto')
    const second = await propose((hands) => void hands.write('a.txt', 'b\n'), { project: 'corto' })
    expect(second.outcome).toEqual({ kind: 'espera_aprobacion' })
  })
})

describe('solo lo que se pidió en este equipo', () => {
  const NOT_HERE = 'Esta orden no se pidió en este equipo: no leí nada.'

  async function notRead(patch: Partial<Order>) {
    const claude = fakeClaude((hands) => void hands.write('a.txt', 'b\n'))
    const trace = join(base, 'traza-git')
    const attempt = job([], patch)
    const outcome = await bare(claude.run, { GIT_TRACE: trace.replaceAll('\\', '/') }).execute(attempt.value)
    expect(failed(outcome)).toBe(NOT_HERE)
    expect(claude.seen).toEqual([])
    expect(attempt.asked).toEqual([])
    // Ni un proceso de git.
    expect(existsSync(trace)).toBe(false)
  }

  it.each(['cambia el saludo', '/commit feat: x', '/push', '/ejecutar node a.js'])('«%s» sin anotar no lee nada', async (request) => {
    createRepo({ 'a.txt': 'a\n' })
    put(project, 'sin-guardar.txt', 'privado\n')
    await notRead({ request })
  })

  it('responde igual exista o no el proyecto, o sin carpetas aprobadas', async () => {
    createRepo({ 'a.txt': 'a\n' })
    await notRead({ project: 'no-existe' })
    await notRead({ project: null })
    values.set('carpetas', '[]')
    await notRead({})
  })
})

describe('cada petición vale para una sola preparación', () => {
  const SPENT = 'Esta orden ya se preparó una vez: no leí nada. Pídela otra vez.'
  const edit = () => fakeClaude((hands) => void hands.write('a.txt', 'b\n'))

  async function spent() {
    const claude = edit()
    const trace = join(base, 'traza-git')
    const again = job([{ ...approved({}), status: 'usada' }])
    const outcome = await bare(claude.run, { GIT_TRACE: trace.replaceAll('\\', '/') }).execute(again.value)
    expect(failed(outcome)).toBe(SPENT)
    expect(claude.seen).toEqual([])
    expect(again.asked).toEqual([])
    expect(existsSync(trace)).toBe(false)
  }

  beforeEach(async () => {
    createRepo({ 'a.txt': 'a\n' })
    await rememberRequest(local, order(), sha256)
  })

  it('tras proponer, una orden otra vez en cola se niega sin leer', async () => {
    expect(await bare(edit().run).execute(job().value)).toEqual({ kind: 'espera_aprobacion' })
    await spent()
  })

  it('tampoco se repite la que terminó sin pedir permiso', async () => {
    expect(await bare(fakeClaude(() => {}).run).execute(job().value)).toMatchObject({ status: 'hecha' })
    await spent()
  })

  it('si falla al pedir el permiso, queda gastada y lo dice', async () => {
    const lost = job()
    lost.value.requestApproval = async () => {
      throw new Error('sin conexión')
    }
    await expect(bare(edit().run).execute(lost.value)).rejects.toThrow('sin conexión')
    await spent()
  })

  it('con Claude en su límite no subió nada: se puede reintentar', async () => {
    const limit = fakeClaude(() => {}, { ok: false, reason: 'limite', detail: 'l' })
    expect(await bare(limit.run).execute(job().value)).toMatchObject({ kind: 'reintentar' })
    expect(await bare(edit().run).execute(job().value)).toEqual({ kind: 'espera_aprobacion' })
  })
})

describe('copias viejas', () => {
  it('barre las propias de más de 2 horas, sin seguir enlaces ni tocar lo demás', async () => {
    const folder = join(temp, 'kairo-trabajo')
    const outside = join(base, 'ajeno')
    put(outside, 'importante.txt', 'x')
    for (const name of ['copia-Vieja1', 'copia-Nueva1', 'otra-cosa']) put(folder, `${name}/f`, 'x')
    symlinkSync(outside, join(folder, 'copia-Enlace'), 'junction')
    const old = new Date(Date.now() - 3 * 3_600_000)
    for (const name of ['copia-Vieja1', 'otra-cosa']) utimesSync(join(folder, name), old, old)
    await work(fakeClaude(() => {}).run).sweep()
    expect(readdirSync(folder).sort()).toEqual(['copia-Enlace', 'copia-Nueva1', 'otra-cosa'])
    expect(statSync(join(outside, 'importante.txt')).isFile()).toBe(true)
  })
})

describe('pedir: Opus solo con permiso de este equipo', { timeout: 60_000 }, () => {
  it('por omisión usa Sonnet; el permiso vale una preparación y se gasta antes de llamar', async () => {
    createRepo({ 'a.txt': 'a\n' })
    const models: (string | undefined)[] = []
    const spentBefore: boolean[] = []
    const run = async (opts: ClaudeOptions): Promise<ClaudeResult> => {
      models.push(opts.model)
      spentBefore.push(!(values.get('permisos-opus') ?? '').includes(order().id))
      return { ok: true, text: 'Nada.' }
    }
    await work(run).execute(job().value)
    await grantOpus(local, order().id)
    askAgain()
    await work(run).execute(job().value)
    askAgain()
    await work(run).execute(job().value)
    expect(models).toEqual(['sonnet', 'opus', 'sonnet'])
    expect(spentBefore).toEqual([true, true, true])
  })

  it('el permiso de otra orden no sirve', async () => {
    createRepo({ 'a.txt': 'a\n' })
    await grantOpus(local, '22222222-2222-4222-8222-222222222222')
    const { claude } = await propose(() => {})
    expect(claude.seen[0]?.model).toBe('sonnet')
  })

  it.each<[Extract<ClaudeResult, { ok: false }>['reason'], boolean]>([
    ['error', true],
    ['limite', false],
    ['sin_sesion', false],
  ])('apunta el fallo de Claude solo si es un error suyo: %s', async (reason, noted) => {
    createRepo({ 'a.txt': 'a\n' })
    await work(fakeClaude(() => {}, { ok: false, reason, detail: 'x' }).run).execute(job().value)
    expect(await claudeFailed(local, order().id)).toBe(noted)
  })

  it('un rechazo de las reglas no cuenta como error de Claude', async () => {
    mkdirSync(project, { recursive: true })
    failed((await propose(() => {})).outcome)
    expect(await claudeFailed(local, order().id)).toBe(false)
  })

  it('dice si hay guion de pruebas, solo en una carpeta aprobada', async () => {
    const where = { local, dataFolder: join(base, 'datos') }
    put(project, 'package.json', JSON.stringify({ scripts: { test: 'vitest run' } }))
    expect(await isApprovedProject(where, 'JUGUETE')).toBe(true)
    expect(await isApprovedProject(where, 'otro')).toBe(false)
    expect(await isApprovedProject(where, '..')).toBe(false)
    expect(await hasTestScript(where, 'juguete')).toBe(true)
    put(project, 'package.json', JSON.stringify({ scripts: { build: 'tsc' } }))
    expect(await hasTestScript(where, 'juguete')).toBe(false)
    put(project, 'package.json', '{')
    expect(await hasTestScript(where, 'juguete')).toBe(false)
  })
})
