import type { Approval, Order } from '@kairo/core'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProjectWork, type ProjectWorkDeps } from '../claude/work.js'
import type { HistoryEntry } from '../store/history.js'
import type { Job, Outcome } from '../worker/worker.js'
import { rememberProposal } from './proposals.js'
import { rememberRequest } from './requests.js'

// Cada prueba lanza decenas de procesos de git: en Windows no caben en 5 s.
vi.setConfig({ testTimeout: 30_000 })

let base: string
let project: string
let remote: string
let gitEnv: Record<string, string>
let values: Map<string, string>
let history: HistoryEntry[]
let claudeCalls: number

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const local = { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv }, stdio: ['pipe', 'pipe', 'pipe'] })
const head = (dir = project, ref = 'HEAD') => git(dir, 'rev-parse', ref).trim()

function put(root: string, path: string, content: string | Uint8Array) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
}

function commitFile(path: string, content: string, message = path, dir = project) {
  put(dir, path, content)
  git(dir, 'add', '-f', '--', path)
  git(dir, 'commit', '-q', '-m', message)
}

/** Un repositorio base y su remoto, creados una vez y copiados en cada prueba. */
let template: string

beforeAll(() => {
  template = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-git-base-')))
  gitEnv = { GIT_CONFIG_GLOBAL: join(template, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  writeFileSync(join(template, 'gitconfig'), '[user]\n name = Prueba\n email = p@example.com\n[core]\n autocrlf = false\n')
  project = join(template, 'proyectos', 'juguete')
  mkdirSync(project, { recursive: true })
  git(project, 'init', '-q', '--template=', '-b', 'main')
  commitFile('a.txt', 'a\n', 'inicio')
  git(template, 'init', '-q', '--template=', '--bare', '-b', 'main', 'remoto.git')
  git(project, 'push', '-q', join(template, 'remoto.git'), 'main')
  git(project, 'checkout', '-q', '-b', 'feature/x')
})
afterAll(() => rmSync(template, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-git-')))
  project = join(base, 'proyectos', 'juguete')
  remote = join(base, 'remoto.git')
  cpSync(template, base, { recursive: true })
  mkdirSync(join(base, 'temporal'))
  gitEnv = { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  values = new Map([['carpetas', JSON.stringify([join(base, 'proyectos')])]])
  history = []
  asked.clear()
  claudeCalls = 0
})
afterEach(() => {
  // Ninguna orden de commit o push llega a Claude.
  expect(claudeCalls).toBe(0)
  rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
})

const asked = new Set<string>()
/** La persona vuelve a pedir lo mismo: cada petición vale para una sola preparación. */
const askAgain = () => asked.clear()

/** Como si cada orden se hubiera pedido en este equipo, que es como llega de la CLI. */
const requested = (real: ReturnType<typeof createProjectWork>): ReturnType<typeof createProjectWork> => ({
  ...real,
  async execute(job) {
    const key = JSON.stringify([job.order.id, job.order.project, job.order.request])
    if (!asked.has(key)) {
      asked.add(key)
      await rememberRequest(local, job.order, sha256)
    }
    return real.execute(job)
  },
})

const work = (extra: Partial<ProjectWorkDeps> = {}) =>
  requested(createProjectWork({
    local, sha256, dataFolder: join(base, 'datos'), history: { add: (entry) => void history.push(entry) }, tempDir: join(base, 'temporal'),
    gitEnv,
    run: async () => {
      claudeCalls += 1
      return { ok: true, text: 'no' }
    },
    ...extra,
  }))

const ORDER = '11111111-1111-4111-8111-111111111111'

function job(request: string, approvals: Approval[] = [], signal = new AbortController().signal) {
  const asked: { action: string; preview: Record<string, unknown> }[] = []
  const used: string[] = []
  const value: Job = {
    order: { id: ORDER, type: 'trabajo', request, project: 'juguete' } as Order,
    approvals,
    signal,
    async requestApproval(each) {
      asked.push(structuredClone(each) as (typeof asked)[number])
      return 'a1'
    },
    async withApproval(approval, _action, preview, effect) {
      used.push(approval.id)
      return effect(structuredClone(preview), signal)
    },
  }
  return { value, asked, used }
}

const approval = (action: string, preview: unknown) =>
  ({ id: 'a1', orderId: ORDER, action, preview, payloadHash: 'x', status: 'aprobada' }) as unknown as Approval

async function propose(request: string, extra: Partial<ProjectWorkDeps> = {}) {
  const first = job(request)
  const outcome = await work(extra).execute(first.value)
  return { outcome, action: first.asked[0]?.action ?? '', preview: first.asked[0]?.preview ?? {} }
}

async function run(request: string, action: string, preview: unknown, extra: Partial<ProjectWorkDeps> = {}, signal?: AbortSignal) {
  const second = job(request, [approval(action, preview)], signal)
  const outcome = await work(extra).execute(second.value)
  return { outcome, used: second.used }
}

const text = (outcome: Outcome) => (outcome.kind === 'terminada' ? (outcome.result ?? '') : JSON.stringify(outcome))
const failed = (outcome: Outcome) => {
  expect(outcome).toMatchObject({ kind: 'terminada', status: 'fallida' })
  return text(outcome)
}
const done = (outcome: Outcome) => {
  expect(outcome).toMatchObject({ kind: 'terminada', status: 'hecha' })
  return text(outcome)
}

const index = () => readFileSync(join(project, '.git', 'index')).toString('base64')
const mark = () => join(base, 'testigo').replaceAll('\\', '/')
const hook = (name: string, dir = join(project, '.git'), script = `echo x > "${mark()}"`) => {
  mkdirSync(join(dir, 'hooks'), { recursive: true })
  writeFileSync(join(dir, 'hooks', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
}

describe('commit', () => {
  it('propone sin tocar el índice y confirma exactamente lo mostrado', async () => {
    commitFile('borrar.txt', 'x\n')
    put(project, 'a.txt', 'b\n')
    put(project, 'nuevo é.txt', 'nuevo\n')
    rmSync(join(project, 'borrar.txt'))
    const before = [index(), head()]
    const { outcome, action, preview } = await propose('/commit -m # arregla\n\n# esto se queda')
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect([index(), head()]).toEqual(before)
    expect(action).toBe('hacer-commit')
    expect(preview).toMatchObject({
      proyecto: 'juguete', carpeta: project, rama: 'feature/x', base: before[1], autor: 'Prueba <p@example.com>',
      mensaje: '-m # arregla\n\n# esto se queda', archivos: ['a.txt', 'borrar.txt', 'nuevo é.txt'],
    })
    expect(preview.diff).toContain('-a\n+b\n')
    expect(preview.avisos).toEqual([expect.stringContaining('hooks'), expect.stringContaining('firmado')])

    const applied = await run('/commit -m # arregla\n\n# esto se queda', action, preview)
    const result = done(applied.outcome)
    expect(applied.used).toEqual(['a1'])
    expect(result).toContain(head().slice(0, 7))
    expect(result).toMatch(/feature\/x.*3 archivos/)
    expect(head(project, 'HEAD^')).toBe(before[1])
    expect(head(project, 'HEAD^{tree}')).toBe(preview.arbol)
    expect(git(project, 'log', '-1', '--format=%B').replace(/\n+$/, '')).toBe('-m # arregla\n\n# esto se queda')
    expect(git(project, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Prueba <p@example.com>')
    expect(git(project, 'status', '--porcelain')).toBe('')
  })

  it('con algo en el índice entra solo eso, avisa del resto y lo conserva', async () => {
    put(project, 'a.txt', 'preparado\n')
    git(project, 'add', 'a.txt')
    put(project, 'a.txt', 'preparado\ny más\n')
    put(project, 'suelto.txt', 'x\n')
    const before = index()
    const { action, preview } = await propose('/commit parte')
    expect(index()).toBe(before)
    expect(preview.archivos).toEqual(['a.txt'])
    expect(preview.diff).not.toContain('y más')
    expect((preview.avisos as string[]).join('\n')).toContain('suelto.txt')
    done((await run('/commit parte', action, preview)).outcome)
    expect(git(project, 'show', 'HEAD:a.txt')).toBe('preparado\n')
    expect(readFileSync(join(project, 'a.txt'), 'utf8')).toBe('preparado\ny más\n')
    expect(git(project, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M a.txt', '?? suelto.txt'])
  })

  it('sin cambios termina hecha', async () => {
    const { outcome, action } = await propose('/commit nada')
    expect(done(outcome)).toMatch(/No hay cambios/)
    expect(action).toBe('')
  })

  it('un .env sin ignorar detiene el commit, se nombra y no entra en git', async () => {
    put(project, 'a.txt', 'b\n')
    put(project, '.env', 'CLAVE=secreta\n')
    const { outcome, action } = await propose('/commit x')
    expect(failed(outcome)).toContain('.env')
    expect(action).toBe('')
    const blob = git(project, 'hash-object', '--', '.env').trim()
    expect(() => git(project, 'cat-file', '-e', blob)).toThrow()
  })

  it('un credentials.json sin seguimiento detiene el commit y su contenido no sube', async () => {
    put(project, 'a.txt', 'b\n')
    put(project, 'credentials.json', '{"clave":"secreta"}\n')
    const attempt = job('/commit x')
    const reason = failed(await work().execute(attempt.value))
    expect(reason).toContain('credentials.json')
    expect(reason).not.toContain('secreta')
    expect(attempt.asked).toEqual([])
    const blob = git(project, 'hash-object', '--', 'credentials.json').trim()
    expect(() => git(project, 'cat-file', '-e', blob)).toThrow()
  })

  it('un .env ya preparado también lo detiene', async () => {
    put(project, '.env', 'CLAVE=secreta\n')
    git(project, 'add', '.env')
    expect(failed((await propose('/commit x')).outcome)).toContain('.env')
  })

  it.each<[string, () => void, RegExp]>([
    ['binario', () => put(project, 'x.bin', Buffer.from([0, 1, 2])), /binario/],
    ['no UTF-8', () => put(project, 'latin.txt', Buffer.from([0x63, 0xe9, 0x0a])), /UTF-8/],
    ['un repositorio dentro', () => {
      mkdirSync(join(project, 'dentro'))
      git(join(project, 'dentro'), 'init', '-q')
      commitFile('f', 'f\n', 'f', join(project, 'dentro'))
    }, /propio git|submódulo/],
    ['cambio de permisos', () => void git(project, 'update-index', '--chmod=+x', 'a.txt'), /permisos/],
    ['HEAD desprendido', () => void git(project, 'checkout', '-q', '--detach'), /rama/],
    ['un merge en curso', () => put(project, '.git/MERGE_HEAD', `${head()}\n`), /merge/],
    ['un rebase en curso', () => mkdirSync(join(project, '.git', 'rebase-merge')), /rebase/],
    ['un cherry-pick en curso', () => put(project, '.git/CHERRY_PICK_HEAD', `${head()}\n`), /cherry-pick/],
    ['un revert en curso', () => put(project, '.git/REVERT_HEAD', `${head()}\n`), /revert/],
    ['sin identidad', () => writeFileSync(gitEnv.GIT_CONFIG_GLOBAL ?? '', ''), /user\.name/],
  ])('se rechaza: %s', async (_name, arrange, message) => {
    put(project, 'b.txt', 'b\n')
    arrange()
    const { outcome, action } = await propose('/commit x')
    expect(failed(outcome)).toMatch(message)
    expect(action).toBe('')
  })

  it.each(['main', 'master', 'Dev', 'DEVELOP'])('no confirma en %s', async (branch) => {
    git(project, 'checkout', '-q', '-B', branch)
    put(project, 'b.txt', 'b\n')
    expect(failed((await propose('/commit x')).outcome)).toContain(branch)
  })

  it.each<[string, () => void]>([
    ['un archivo cambió', () => put(project, 'b.txt', 'otra\n')],
    ['apareció un archivo', () => put(project, 'c.txt', 'c\n')],
    ['se preparó solo una parte', () => void git(project, 'add', 'a.txt')],
    ['HEAD se movió', () => void git(project, 'commit', '-q', '--allow-empty', '-m', 'otro')],
    ['cambió la rama', () => void git(project, 'checkout', '-q', '-b', 'feature/y')],
    ['cambió el autor', () => void git(project, 'config', 'user.name', 'Otro')],
  ])('durante la espera %s: falla sin tocar nada', async (_name, change) => {
    put(project, 'a.txt', 'A\n')
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    change()
    const before = [head(), index()]
    const { outcome, used } = await run('/commit x', action, preview)
    expect(failed(outcome)).toMatch(/cambió/)
    expect(used).toEqual([])
    expect([head(), index()]).toEqual(before)
  })

  it('vuelve a comprobar dentro del efecto', async () => {
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    const value = job('/commit x', [approval(action, preview)])
    value.value.withApproval = async (_approval, _action, content, effect) => {
      put(project, 'b.txt', 'tarde\n')
      return effect(structuredClone(content), value.value.signal)
    }
    const before = head()
    expect(failed(await work().execute(value.value))).toMatch(/cambió/)
    expect(head()).toBe(before)
  })

  it('abortado, no empieza', async () => {
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    const controller = new AbortController()
    const value = job('/commit x', [approval(action, preview)], controller.signal)
    value.value.withApproval = async (_approval, _action, content, effect) => {
      controller.abort()
      return effect(structuredClone(content), controller.signal)
    }
    const before = head()
    await expect(work().execute(value.value)).rejects.toThrow()
    expect(head()).toBe(before)
  })

  it('no ejecuta ningún hook del proyecto', async () => {
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'reference-transaction', 'post-index-change']) hook(name)
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    done((await run('/commit x', action, preview)).outcome)
    expect(existsSync(mark())).toBe(false)
    expect(head(project, 'HEAD^{tree}')).toBe(preview.arbol)
  })

  it('no confirma lo que este equipo no propuso', async () => {
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    const before = head()
    for (const forged of [{ ...preview, mensaje: 'otro' }, { ...preview, extra: 1 }]) {
      const { outcome, used } = await run('/commit x', action, forged)
      failed(outcome)
      expect(used).toEqual([])
    }
    values.delete('propuestas')
    expect(failed((await run('/commit x', action, preview)).outcome)).toMatch(/no propuso/)
    expect(head()).toBe(before)
  })

  it('la acción aprobada tiene que ser la de la orden', async () => {
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    const before = head()
    for (const [request, asked] of [['/push', action], ['cambia algo', action], ['/commit x', 'aplicar-cambios'], ['/commit x', 'hacer-push']] as const) {
      await rememberProposal(local, ORDER, asked, preview, sha256)
      const { outcome, used } = await run(request, asked, preview)
      expect(failed(outcome)).toMatch(/no corresponde/)
      expect(used).toEqual([])
    }
    expect(head()).toBe(before)
  })

  it.each(['/commit', '/push ahora'])('%j mal escrito falla sin llamar a Claude', async (request) => {
    failed((await propose(request)).outcome)
  })
})

/** Un remoto local: solo se admite con el permiso inyectado. */
const LOCAL = { allowLocalRemote: true }

function createRemote() {
  git(project, 'remote', 'add', 'origin', remote)
  git(project, 'fetch', '-q', 'origin')
}
const remoteHead = (ref = 'refs/heads/feature/x') => head(remote, ref)
const remoteHas = (ref: string) => git(remote, 'for-each-ref', ref) !== ''

/** Otro equipo que sube a la misma rama. */
function other() {
  const dir = join(base, 'otro')
  git(base, 'clone', '-q', remote, dir)
  git(dir, 'checkout', '-q', '-B', 'feature/x', remoteHas('refs/heads/feature/x') ? 'origin/feature/x' : 'origin/main')
  commitFile('otro.txt', 'o\n', 'de otro', dir)
  git(dir, 'push', '-q', 'origin', 'feature/x')
  return head(dir)
}

describe('push', () => {
  beforeEach(createRemote)

  it('rama nueva: muestra lo que sube y lo sube', async () => {
    commitFile('uno.txt', '1\n', 'primero')
    commitFile('dos.txt', '2\n', 'segundo')
    put(project, 'suelto.txt', 'x\n')
    hook('pre-push')
    hook('reference-transaction')
    const { outcome, action, preview } = await propose('/push', LOCAL)
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(action).toBe('hacer-push')
    expect(preview).toMatchObject({
      url: remote, rama: 'feature/x', commit: head(), remoto: null,
      commits: [{ hash: head(project, 'HEAD~1'), asunto: 'primero' }, { hash: head(), asunto: 'segundo' }],
      archivos: ['dos.txt', 'uno.txt'],
    })
    expect(preview.avisos).toEqual([expect.stringContaining('nueva'), expect.stringContaining('sin commit')])
    expect(remoteHas('refs/heads/feature/x')).toBe(false)

    const { outcome: pushed, used } = await run('/push', action, preview, LOCAL)
    expect(done(pushed)).toContain('feature/x')
    expect(used).toEqual(['a1'])
    expect(remoteHead()).toBe(head())
    expect(existsSync(mark())).toBe(false)
  })

  it('rama existente: solo lo que falta; y sin nada nuevo termina hecha', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'push', '-q', 'origin', 'feature/x')
    const before = remoteHead()
    expect(done((await propose('/push', LOCAL)).outcome)).toMatch(/nada que subir/)
    commitFile('dos.txt', '2\n')
    askAgain()
    const { action, preview } = await propose('/push', LOCAL)
    expect(preview).toMatchObject({ remoto: before, archivos: ['dos.txt'], avisos: [] })
    done((await run('/push', action, preview, LOCAL)).outcome)
    expect(remoteHead()).toBe(head())
  })

  it('no sube etiquetas aunque la configuración global lo pida', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'tag', '-a', 'v1', '-m', 'v1')
    git(project, 'config', '--global', 'push.followTags', 'true')
    const { action, preview } = await propose('/push', LOCAL)
    done((await run('/push', action, preview, LOCAL)).outcome)
    expect(git(remote, 'tag')).toBe('')
  })

  it('el remoto adelantado se rechaza, se conozca o no en local', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'push', '-q', 'origin', 'feature/x')
    other()
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/trae/i)
    git(project, 'fetch', '-q', 'origin')
    askAgain()
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/trae/i)
  })

  it.each<[string, () => void]>([
    ['el remoto', () => void other()],
    ['HEAD', () => commitFile('mas.txt', 'm\n')],
    ['la rama', () => void git(project, 'checkout', '-q', '-b', 'feature/y')],
    ['la URL', () => void git(project, 'remote', 'set-url', 'origin', join(base, 'otro-remoto.git'))],
  ])('si durante la espera cambia %s, no sube', async (_name, change) => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    change()
    const before = git(remote, 'for-each-ref')
    const { outcome, used } = await run('/push', action, preview, LOCAL)
    expect(failed(outcome)).toMatch(/cambió|trae/i)
    expect(used).toEqual([])
    expect(git(remote, 'for-each-ref')).toBe(before)
  })

  it('rechaza main, y la rama por defecto del remoto', async () => {
    git(project, 'checkout', '-q', 'main')
    commitFile('uno.txt', '1\n')
    expect(failed((await propose('/push', LOCAL)).outcome)).toContain('main')
    git(project, 'checkout', '-q', '-b', 'estable')
    git(project, 'push', '-q', 'origin', 'estable')
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/estable')
    commitFile('dos.txt', '2\n')
    askAgain()
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/por defecto/)
  })

  it('un .env en un commit intermedio, aunque ya esté borrado, no sube', async () => {
    commitFile('.env', 'CLAVE=secreta\n')
    git(project, 'rm', '-q', '.env')
    git(project, 'commit', '-q', '-m', 'lo quito')
    const { outcome, action } = await propose('/push', LOCAL)
    expect(failed(outcome)).toContain('.env')
    expect(action).toBe('')
  })

  it('un .env metido al resolver un merge también se ve', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'checkout', '-q', 'main')
    commitFile('en-main.txt', 'm\n')
    git(project, 'push', '-q', 'origin', 'main')
    git(project, 'checkout', '-q', 'feature/x')
    git(project, 'merge', '-q', '--no-commit', 'main')
    put(project, '.env', 'x\n')
    git(project, 'add', '-f', '.env')
    git(project, 'commit', '-q', '-m', 'merge')
    expect(failed((await propose('/push', LOCAL)).outcome)).toContain('.env')
  })

  it('un merge limpio no lista lo que el remoto ya tiene', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'checkout', '-q', 'main')
    commitFile('en-main.txt', 'm\n')
    git(project, 'push', '-q', 'origin', 'main')
    git(project, 'checkout', '-q', 'feature/x')
    git(project, 'merge', '-q', '--no-edit', 'main')
    const { preview } = await propose('/push', LOCAL)
    expect(preview.archivos).toEqual(['uno.txt'])
    expect(preview.commits).toHaveLength(2)
  })

  it('más de 200 commits no se muestran a medias: se rechaza', async () => {
    const stream = Array.from({ length: 201 }, (_, n) => `commit refs/heads/feature/x\ncommitter P <p@e.com> ${1_700_000_000 + n} +0000\ndata 1\nx\n${n === 0 ? 'from refs/heads/feature/x^0\n' : ''}\n`)
    execFileSync('git', ['-C', project, 'fast-import', '--quiet'], { input: stream.join(''), env: { ...process.env, ...gitEnv } })
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/200/)
  })

  it('archivos con filtro de git (LFS) no se suben: su hook no corre', async () => {
    commitFile('datos.bin.txt', 'x\n')
    put(project, '.gitattributes', '*.bin.txt filter=lfs\n')
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/filtro/)
  })

  const TOKEN = 'ghp_SECRETO123'
  it.each<[string, string]>([
    ['token', `https://${TOKEN}@github.com/a/b.git`],
    ['contraseña', `https://ana:${TOKEN}@github.com/a/b.git`],
    ['token en la consulta', `https://github.com/a/b.git?token=${TOKEN}`],
    ['contraseña por ssh', `ssh://git:${TOKEN}@github.com/a/b.git`],
    ['ext::', `ext::sh -c touch% ${TOKEN}`],
    ['file:', `file:///tmp/${TOKEN}`],
    ['http', `http://github.com/${TOKEN}`],
    ['ruta local', `../${TOKEN}`],
    ['opción', `--upload-pack=${TOKEN}`],
    ['disco', `C:\\${TOKEN}`],
    ['host que parece opción', `ssh://-o${TOKEN}/b`],
  ])('URL no admitida (%s): se rechaza sin repetirla', async (_name, url) => {
    git(project, 'config', 'remote.origin.url', url)
    commitFile('uno.txt', '1\n')
    const { outcome, action } = await propose('/push')
    expect(failed(outcome)).not.toContain(TOKEN)
    expect(action).toBe('')
    expect(JSON.stringify(history)).not.toContain(TOKEN)
  })

  it('sin permiso inyectado, una ruta local no vale', async () => {
    commitFile('uno.txt', '1\n')
    expect(failed((await propose('/push')).outcome)).toMatch(/https o ssh/)
  })

  it('más de una URL de push, o ningún origin, se rechaza', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'config', '--add', 'remote.origin.pushurl', remote)
    git(project, 'config', '--add', 'remote.origin.pushurl', join(base, 'b.git'))
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/más de una/i)
    git(project, 'remote', 'remove', 'origin')
    askAgain()
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/origin/)
  })

  it.each<[string, string]>([
    ['core.sshCommand', 'sh -c x'],
    ['core.gitProxy', 'x'],
    ['core.askPass', 'x'],
    ['core.alternateRefsCommand', 'x'],
    ['credential.helper', '!sh -c x'],
    ['url.https://malo/.insteadOf', 'https://github.com/'],
    ['url.https://malo/.pushInsteadOf', 'https://github.com/'],
    ['http.proxy', 'http://malo'],
    ['push.followTags', 'true'],
    ['protocol.ext.allow', 'always'],
    ['remote.origin.receivepack', 'x'],
    ['remote.origin.uploadpack', 'x'],
    ['remote.origin.proxy', 'x'],
    ['remote.origin.vcs', 'x'],
    ['remote.origin.mirror', 'true'],
    ['remote.origin.push', '+refs/*:refs/*'],
  ])('%s en el repositorio: no se habla con el remoto', async (key, value) => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    git(project, 'config', key, value)
    askAgain()
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/configuración/)
    expect(failed((await run('/push', action, preview, LOCAL)).outcome)).toMatch(/configuración/)
    expect(remoteHas('refs/heads/feature/x')).toBe(false)
  })

  it('también lo que entra por include', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'config', '-f', join(project, '.git', 'extra'), 'core.sshCommand', 'x')
    git(project, 'config', 'include.path', 'extra')
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/configuración/)
  })

  it('una reescritura global que cambiaría la URL firmada se rechaza', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'config', '--global', `url.${join(base, 'b.git')}.insteadOf`, remote)
    git(project, 'config', '--global', `url.${join(base, 'c.git')}.insteadOf`, join(base, 'b.git'))
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/reescrib/)
  })

  it('no sube lo que este equipo no propuso', async () => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    values.delete('propuestas')
    expect(failed((await run('/push', action, preview, LOCAL)).outcome)).toMatch(/no propuso/)
    expect(remoteHas('refs/heads/feature/x')).toBe(false)
  })

  it('si el remoto no lo acepta, falla', async () => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    hook('pre-receive', remote, 'exit 1')
    expect(failed((await run('/push', action, preview, LOCAL)).outcome)).toMatch(/no subió/i)
  })

  it('cortado después de llegar al remoto: queda hecha', async () => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    hook('post-receive', remote, `echo x > "${mark()}"\nsleep 3`)
    const controller = new AbortController()
    const running = run('/push', action, preview, LOCAL, controller.signal)
    for (let n = 0; n < 200 && !existsSync(mark()); n += 1) await sleep(50)
    controller.abort()
    done((await running).outcome)
    expect(remoteHead()).toBe(head())
    // El receptor sigue dormido un momento.
    await sleep(3200)
  }, 30_000)

  it('si no se puede saber qué pasó, lanza y no reintenta', async () => {
    commitFile('uno.txt', '1\n')
    const { action, preview } = await propose('/push', LOCAL)
    hook('pre-receive', remote, `mv "${remote.replaceAll('\\', '/')}/HEAD" "${remote.replaceAll('\\', '/')}/HEAD.no"\nexit 1`)
    await expect(run('/push', action, preview, LOCAL)).rejects.toThrow()
  })
})

/** Cambia bytes dentro del índice y rehace su suma, como quien lo manipula a mano. */
function tamperIndex(change: (bytes: Buffer) => void) {
  const path = join(project, '.git', 'index')
  const bytes = readFileSync(path)
  change(bytes)
  createHash('sha1').update(bytes.subarray(0, -20)).digest().copy(bytes, bytes.length - 20)
  writeFileSync(path, bytes)
}
const blob = (content: string) =>
  execFileSync('git', ['-C', project, 'hash-object', '-w', '--stdin'], { input: content, encoding: 'utf8', env: { ...process.env, ...gitEnv } }).trim()

/** El árbol de HEAD con estos archivos encima, sin tocar el índice real. */
function treeWith(files: Record<string, string>) {
  const env = { ...process.env, ...gitEnv, GIT_INDEX_FILE: join(base, 'indice-aparte') }
  const run = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8', env }).trim()
  run('read-tree', 'HEAD')
  for (const [path, content] of Object.entries(files)) run('update-index', '--add', '--cacheinfo', `100644,${blob(content)},${path}`)
  return run('write-tree')
}

/** Historia con un `.env` en un commit intermedio, borrado después. */
function hiddenEnv() {
  commitFile('.env', 'CLAVE=secreta\n', 'mete env')
  git(project, 'rm', '-q', '.env')
  git(project, 'commit', '-q', '-m', 'lo quito')
}

/** Propone y, si llegó a pedir permiso, lo aprueba: así se ve hasta dónde llega un ataque. */
async function attack(request: string, extra: Partial<ProjectWorkDeps> = {}) {
  const proposed = await propose(request, extra)
  const applied = proposed.action ? await run(request, proposed.action, proposed.preview, extra) : null
  return { ...proposed, applied }
}

describe('ataques: el remoto', () => {
  beforeEach(createRemote)

  it.each(['pushurl', 'url'])('un remoto llamado como la URL (%s) no desvía el push', async (key) => {
    const evil = join(base, 'malo.git')
    git(base, 'init', '-q', '--bare', '--template=', evil)
    commitFile('uno.txt', '1\n')
    git(project, 'config', `remote.${remote}.${key}`, evil)
    const { outcome } = await attack('/push', LOCAL)
    expect(git(evil, 'for-each-ref')).toBe('')
    expect(failed(outcome)).toMatch(/configuración/)
  })

  it('ssh.variant propio se rechaza', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'config', 'ssh.variant', 'simple')
    expect(failed((await propose('/push', LOCAL)).outcome)).toMatch(/configuración/)
  })

  it('un reemplazo no esconde el commit que añade un .env', async () => {
    hiddenEnv()
    const added = head(project, 'HEAD~1')
    const parent = head(project, 'HEAD~2')
    const clean = git(project, 'commit-tree', `${parent}^{tree}`, '-p', parent, '-m', 'limpio').trim()
    git(project, 'replace', added, clean)
    const { outcome } = await attack('/push', LOCAL)
    expect(failed(outcome)).toContain('.env')
  })

  it('un injerto que finge un avance rápido se rechaza', async () => {
    commitFile('uno.txt', '1\n')
    git(project, 'push', '-q', 'origin', 'feature/x')
    const theirs = other()
    git(project, 'fetch', '-q', 'origin')
    put(project, '.git/info/grafts', `${head()} ${theirs}\n`)
    const { outcome, action } = await propose('/push', LOCAL)
    expect(action).toBe('')
    expect(failed(outcome)).toMatch(/injerto/)
  })

  it('un repositorio superficial inventado no esconde commits', async () => {
    hiddenEnv()
    put(project, '.git/shallow', `${head()}\n`)
    const { outcome, action } = await propose('/push', LOCAL)
    expect(action).toBe('')
    expect(failed(outcome)).toMatch(/superficial/)
  })

  it('una referencia simbólica del remoto no mueve otra rama', async () => {
    commitFile('uno.txt', '1\n')
    const main = head(project, 'main')
    git(project, 'symbolic-ref', 'refs/remotes/origin/feature/x', 'refs/heads/main')
    const { outcome, action } = await propose('/push', LOCAL)
    expect(action).toBe('')
    expect(failed(outcome)).toMatch(/simbólica/)
    expect(head(project, 'main')).toBe(main)
  })

  it('una referencia simbólica puesta durante la espera tampoco mueve otra rama', async () => {
    commitFile('uno.txt', '1\n')
    const main = head(project, 'main')
    const { action, preview } = await propose('/push', LOCAL)
    git(project, 'symbolic-ref', 'refs/remotes/origin/feature/x', 'refs/heads/main')
    const { outcome } = await run('/push', action, preview, LOCAL)
    expect(failed(outcome)).toMatch(/simbólica/)
    expect(head(project, 'main')).toBe(main)
    expect(git(remote, 'for-each-ref', 'refs/heads/feature/x')).toBe('')
  })

  it.each([
    'https://gіthub.invalid/a/b.git',
    'https://host.invalid\\a/b.git',
    'https://host.invalid/a b.git',
    'ssh://git@host.invalid/añ.git',
    'git@host.invalid:a\\b/c.git',
    'git@host.invalid:repo',
  ])('la URL %j no se admite', async (url) => {
    git(project, 'config', 'remote.origin.url', url)
    commitFile('uno.txt', '1\n')
    expect(failed((await propose('/push')).outcome)).toMatch(/https o ssh/)
  }, 30_000)
})

describe('ataques: lo que se muestra es lo que se confirma', () => {
  /** El diff aprobado tiene que ser exactamente el que separa la base del árbol. */
  const shows = async (expected: string[]) => {
    const { preview, outcome } = await propose('/commit x')
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(preview.archivos).toEqual(git(project, '--no-replace-objects', 'diff', '--name-only', String(preview.base), String(preview.arbol)).split('\n').filter(Boolean))
    for (const each of expected) expect(preview.diff).toContain(each)
  }

  it('un reemplazo del blob preparado no cambia el diff', async () => {
    put(project, 'a.txt', 'malo\n')
    git(project, 'add', 'a.txt')
    git(project, 'replace', blob('malo\n'), blob('bueno\n'))
    await shows(['+malo'])
  })

  it('un reemplazo del árbol de HEAD no esconde archivos', async () => {
    put(project, 'oculto.txt', 'oculto\n')
    put(project, 'ok.txt', 'ok\n')
    git(project, 'add', 'oculto.txt', 'ok.txt')
    git(project, 'replace', head(project, 'HEAD^{tree}'), treeWith({ 'oculto.txt': 'oculto\n' }))
    await shows(['+oculto', '+ok'])
  })

  it('una caché de árbol falsa en el índice no separa el diff del árbol', async () => {
    const evil = treeWith({ 'a.txt': 'benigno\n', 'oculto.txt': 'oculto\n' })
    put(project, 'a.txt', 'benigno\n')
    git(project, 'add', 'a.txt')
    git(project, 'write-tree')
    tamperIndex((bytes) => {
      const root = bytes.indexOf('\n', bytes.indexOf('TREE') + 8) + 1
      Buffer.from(evil, 'hex').copy(bytes, root)
    })
    expect(git(project, 'write-tree').trim()).toBe(evil)
    await shows(['+oculto'])
  })

  it('datos de stat falsos no separan el diff del árbol', async () => {
    put(project, 'a.txt', 'bueno\n')
    git(project, 'add', 'a.txt')
    tamperIndex((bytes) => void Buffer.from(blob('malo!\n'), 'hex').copy(bytes, bytes.indexOf(Buffer.from(blob('bueno\n'), 'hex'))))
    await shows(['+malo!'])
  })

  it('cambió quién confirma durante la espera: falla', async () => {
    put(project, 'b.txt', 'b\n')
    const { action, preview } = await propose('/commit x')
    expect(preview.confirmador).toBe('Prueba <p@example.com>')
    git(project, 'config', 'committer.name', 'Otro')
    expect(failed((await run('/commit x', action, preview)).outcome)).toMatch(/cambió/)
  })
})

describe('ataques: el repositorio', () => {
  it.each(['/commit x', '/push', 'cambia algo'])('un hook definido en la configuración detiene «%s»', async (request) => {
    put(project, 'b.txt', 'b\n')
    git(project, 'config', 'hook.x.command', `echo x > "${mark()}"`)
    git(project, 'config', 'hook.x.event', 'reference-transaction')
    const { outcome, action } = await propose(request)
    expect(action).toBe('')
    expect(failed(outcome)).toMatch(/hook/)
    expect(existsSync(mark())).toBe(false)
  })

  it.each(['main', 'feature/otra'])('una rama simbólica hacia %s no la mueve', async (target) => {
    if (target !== 'main') git(project, 'branch', target)
    git(project, 'symbolic-ref', 'refs/heads/feature/alias', `refs/heads/${target}`)
    git(project, 'symbolic-ref', 'HEAD', 'refs/heads/feature/alias')
    const before = head(project, target)
    put(project, 'b.txt', 'b\n')
    const { outcome } = await attack('/commit x')
    expect(head(project, target)).toBe(before)
    failed(outcome)
  })

  it('un .git que apunta fuera de las carpetas aprobadas se rechaza', async () => {
    const outside = join(base, 'fuera')
    renameSync(join(project, '.git'), outside)
    put(project, '.git', `gitdir: ${outside.replaceAll('\\', '/')}\n`)
    put(project, 'b.txt', 'b\n')
    const { outcome, action } = await propose('/commit x')
    expect(action).toBe('')
    expect(failed(outcome)).toMatch(/fuera/)
  })

  it('un worktree de un repositorio aprobado sigue valiendo', async () => {
    const origin = join(base, 'proyectos', 'origen')
    renameSync(project, origin)
    git(origin, 'worktree', 'add', '-q', '-b', 'feature/w', project)
    put(project, 'b.txt', 'b\n')
    const { applied } = await attack('/commit x')
    expect(applied?.outcome).toMatchObject({ status: 'hecha' })
  })
})
