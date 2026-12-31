import { payloadHash, type Approval, type Order } from '@kairo/core'
import { createHash } from 'node:crypto'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProjectWork, type ProjectWorkDeps } from '../claude/work.js'
import type { HistoryEntry } from '../store/history.js'
import type { Job, Outcome } from '../worker/worker.js'
import { rememberYes } from './command-approval.js'
import { saveOutput } from './output.js'
import { rememberProposal } from './proposals.js'
import { rememberRequest } from './requests.js'

// Cada prueba lanza procesos de verdad.
vi.setConfig({ testTimeout: 60_000 })

const windows = process.platform === 'win32'
const ORDER = '11111111-1111-4111-8111-111111111111'

let base: string
let project: string
let values: Map<string, string>
let history: HistoryEntry[]
let strays: number[]

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const local = { get: async (key: string) => values.get(key) ?? null, set: async (key: string, value: string) => void values.set(key, value) }

function put(path: string, content: string, root = project) {
  const full = join(root, path)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content)
  return full
}

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-orden-')))
  project = join(base, 'proyectos', 'juguete')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(base, 'temporal'))
  values = new Map([['carpetas', JSON.stringify([join(base, 'proyectos')])]])
  history = []
  asked.clear()
  strays = []
})
afterEach(() => {
  vi.unstubAllEnvs()
  for (const pid of strays) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Ya no está.
    }
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 })
})

const asked = new Set<string>()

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
    run: async () => {
      throw new Error('Un comando no llama a Claude.')
    },
    ...extra,
  }))

function job(command: string, approvals: Approval[] = [], signal = new AbortController().signal) {
  const asked: { action: string; preview: Preview }[] = []
  const used: string[] = []
  const value: Job = {
    order: { id: ORDER, type: 'trabajo', request: `/ejecutar ${command}`, project: 'juguete' } as Order,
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

type Preview = {
  proyecto: string
  carpeta: string
  programa: string
  argumentos: string[]
  comando: string
  guiones: { nombre: string; texto: string }[]
  avisos: string[]
}

const approval = (preview: unknown, action = 'ejecutar-comando') =>
  ({ id: 'a1', orderId: ORDER, action, preview, payloadHash: 'x', status: 'aprobada' }) as unknown as Approval

async function propose(command: string, extra: Partial<ProjectWorkDeps> = {}) {
  const first = job(command)
  const outcome = await work(extra).execute(first.value)
  return { outcome, action: first.asked[0]?.action ?? '', preview: first.asked[0]?.preview as Preview }
}

/** El «sí» que da la persona en este equipo. */
const yes = (preview: unknown) =>
  rememberYes(local, { approvalId: 'a1', orderId: ORDER, hash: payloadHash('ejecutar-comando', preview, sha256) })

async function run(command: string, preview: unknown, extra: Partial<ProjectWorkDeps> = {}, signal?: AbortSignal) {
  await yes(preview)
  const second = job(command, [approval(preview)], signal)
  const outcome = await work(extra).execute(second.value)
  return { outcome, used: second.used }
}

/** Proponer y, con el «sí», ejecutar. */
async function both(command: string, extra: Partial<ProjectWorkDeps> = {}) {
  const proposed = await propose(command, extra)
  expect(proposed.outcome).toEqual({ kind: 'espera_aprobacion' })
  return { ...(await run(command, proposed.preview, extra)), preview: proposed.preview }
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

const logFile = () => join(base, 'datos', 'salidas', `${ORDER}.log`)
const log = () => readFileSync(logFile(), 'utf8')
/** Lo que escribió el programa, sin la cabecera. */
const output = () => log().slice(log().indexOf('\n\n') + 2)

async function until(check: () => boolean, ms = 15_000) {
  const limit = Date.now() + ms
  while (!check()) {
    if (Date.now() > limit) throw new Error('No llegó a tiempo.')
    await sleep(50)
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Un programa plantado que, si llegara a correr, dejaría un testigo. */
function plant(folder: string) {
  const file = join(folder, windows ? 'plantado.exe' : 'plantado')
  put(file.slice(folder.length + 1), windows ? 'no es un programa' : `#!/bin/sh\necho x > '${join(base, 'testigo')}'\n`, folder)
  if (!windows) chmodSync(file, 0o755)
}

/** Un guion que lanza otro proceso, que anota su pid y no termina. */
function spawner(detached: boolean) {
  put('nieto.js', "require('node:fs').writeFileSync('nieto.pid', String(process.pid))\nsetInterval(() => {}, 1000)\n")
  put(
    'padre.js',
    `const child = require('node:child_process').spawn(process.execPath, ['nieto.js'], { stdio: 'inherit', detached: ${detached} })
child.unref()
console.log('padre en marcha')
${detached ? "const fs = require('node:fs')\nconst wait = setInterval(() => fs.existsSync('nieto.pid') && clearInterval(wait), 20)" : 'setInterval(() => {}, 1000)'}
`,
  )
  const pidFile = join(project, 'nieto.pid')
  const pid = () => {
    const value = Number(existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '')
    if (value > 0 && !strays.includes(value)) strays.push(value)
    return value
  }
  return { pid }
}

describe('/ejecutar · propuesta', () => {
  it('muestra carpeta, programa y argumentos exactos sin ejecutar nada', async () => {
    put('marca.js', "require('node:fs').writeFileSync('corrio', 'x')\n")
    const { outcome, action, preview } = await propose('node marca.js "a b"')
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(action).toBe('ejecutar-comando')
    expect(preview).toMatchObject({
      proyecto: 'juguete', carpeta: project, argumentos: ['marca.js', 'a b'], comando: 'node marca.js "a b"', guiones: [],
    })
    expect(preview.programa).toMatch(windows ? /[\\/]node\.exe$/i : /\/node$/)
    expect(preview.avisos).toEqual([expect.stringContaining('permisos'), expect.stringContaining('en ese momento')])
    expect(existsSync(join(project, 'corrio'))).toBe(false)
    expect(existsSync(logFile())).toBe(false)
  })

  it.each(['cmd', 'CMD.EXE', 'powershell', 'PowerShell.exe', 'pwsh', 'bash', 'sh', 'zsh', 'dash', 'fish', 'wsl', 'Bash.Exe'])(
    'no lanza un intérprete: %s',
    async (name) => {
      const { outcome, action } = await propose(`${name} x`)
      expect(failed(outcome)).toMatch(/intérprete/)
      expect(action).toBe('')
    },
  )

  it.each(['git status', 'GIT.EXE push'])('git se hace con sus comandos: %s', async (command) => {
    expect(failed((await propose(command)).outcome)).toContain('/commit y /push')
  })

  it.each(['./node', 'bin/node', '"C:\\Windows\\System32\\whoami.exe"', '/bin/ls', '..'])('solo un nombre, sin ruta: %s', async (name) => {
    expect(failed((await propose(name)).outcome)).toMatch(/nombre/)
  })

  it('un programa que no está lo dice', async () => {
    expect(failed((await propose('no-existe-en-ningun-sitio')).outcome)).toMatch(/No encontré/)
  })

  it('no busca en el proyecto, en la carpeta actual, en rutas relativas ni en node_modules/.bin', async () => {
    const elsewhere = join(base, 'otro', 'node_modules', '.bin')
    const gyp = join(base, 'otro', 'node-gyp-bin')
    const current = join(base, 'actual')
    const link = join(base, 'atajo')
    for (const folder of [project, join(project, 'bin'), join(project, 'node_modules', '.bin'), elsewhere, gyp, current]) {
      mkdirSync(folder, { recursive: true })
      plant(folder)
    }
    symlinkSync(join(project, 'bin'), link, 'junction')
    const before = process.cwd()
    process.chdir(current)
    try {
      vi.stubEnv('PATH', ['.', '', 'bin', project, join(project, 'bin'), join(project, 'node_modules', '.bin'), elsewhere, gyp, link].join(delimiter))
      const { outcome, action } = await propose('plantado')
      expect(failed(outcome)).toMatch(/No encontré/)
      expect(action).toBe('')
    } finally {
      process.chdir(before)
    }
  })

  it.runIf(windows)('un .cmd o .bat se rechaza explicándolo', async () => {
    const tools = join(base, 'herramientas')
    put('algo.cmd', '@echo off\r\n', tools)
    put('otro.bat', '@echo off\r\n', tools)
    vi.stubEnv('PATH', tools)
    for (const name of ['algo', 'otro', 'algo.cmd']) expect(failed((await propose(name)).outcome)).toMatch(/\.cmd|\.bat/)
  })

  it('una carpeta donde no se escribe no admite comandos', async () => {
    values.set('vault', project)
    const { outcome, action } = await propose('node -v')
    expect(failed(outcome)).toContain('no se escribe')
    expect(action).toBe('')
  })

  it('una vista previa enorme no se propone', async () => {
    put('package.json', JSON.stringify({ scripts: { big: 'x'.repeat(600_000) } }))
    expect(failed((await propose('npm run big')).outcome)).toMatch(/demasiado grande/)
  })
})

describe('/ejecutar · npm', () => {
  const pkg = (scripts: Record<string, string>) => put('package.json', JSON.stringify({ name: 'juguete', version: '1.0.0', scripts }))

  it('muestra el guion con sus pre y post y lo ejecuta con npm de verdad', async () => {
    put('saluda.js', "console.log('hola desde el guion')\n")
    pkg({ presaluda: 'node -v', saluda: 'node saluda.js', postsaluda: 'node -v', otro: 'x' })
    const { outcome, preview } = await both('npm run saluda')
    expect(preview.guiones).toEqual([
      { nombre: 'presaluda', texto: 'node -v' },
      { nombre: 'saluda', texto: 'node saluda.js' },
      { nombre: 'postsaluda', texto: 'node -v' },
    ])
    if (windows) {
      expect(preview.programa).toMatch(/node\.exe$/i)
      expect(preview.argumentos[0]).toMatch(/npm-cli\.js$/)
    }
    expect(preview.argumentos.slice(-2)).toEqual(['run', 'saluda'])
    done(outcome)
    expect(output()).toContain('hola desde el guion')
  })

  it.each<[string, string[]]>([
    ['npm test', ['pretest', 'test']],
    ['npm t', ['pretest', 'test']],
    ['npm start', ['start']],
    ['npm restart', ['stop', 'start']],
    ['npm run-script test', ['pretest', 'test']],
  ])('%s', async (command, names) => {
    pkg({ pretest: 'a', test: 'b', start: 'c', stop: 'd' })
    expect((await propose(command)).preview.guiones.map((each) => each.nombre)).toEqual(names)
  })

  it.each(['npm run test -w uno', 'npm --workspaces test', 'npm run test --prefix otra', 'npm install', 'npm run no-existe'])(
    'avisa cuando no sabe qué guion corre: %s',
    async (command) => {
      pkg({ test: 'b' })
      const { preview } = await propose(command)
      expect(preview.avisos.length).toBeGreaterThan(2)
      expect(preview.avisos.join(' ')).toContain('guion')
    },
  )

  it('si el guion cambió entre la propuesta y el «sí», no se ejecuta', async () => {
    put('a.js', "require('node:fs').writeFileSync('corrio', 'x')\n")
    pkg({ a: 'node a.js' })
    const { preview } = await propose('npm run a')
    pkg({ a: 'node a.js && node -v' })
    const applied = await run('npm run a', preview)
    expect(failed(applied.outcome)).toMatch(/cambió/)
    expect(applied.used).toEqual([])
    expect(existsSync(join(project, 'corrio'))).toBe(false)
  })
})

describe('/ejecutar · aprobación', () => {
  const marker = () => put('a.js', "require('node:fs').writeFileSync('corrio', 'x')\n")
  const ran = () => existsSync(join(project, 'corrio'))

  it('una aprobación que este equipo no propuso no ejecuta nada', async () => {
    marker()
    const { preview } = await propose('node a.js')
    values.delete('propuestas')
    const applied = await run('node a.js', preview)
    expect(failed(applied.outcome)).toMatch(/no propuso/)
    expect(applied.used).toEqual([])
    expect(ran()).toBe(false)
  })

  it('ni con el contenido cambiado', async () => {
    marker()
    const { preview } = await propose('node -v')
    failed((await run('node -v', { ...preview, argumentos: ['a.js'] })).outcome)
    // Ni aunque figure como propuesta: se reconstruye desde la orden.
    await rememberProposal(local, ORDER, 'ejecutar-comando', { ...preview, argumentos: ['a.js'] }, sha256)
    expect(failed((await run('node -v', { ...preview, argumentos: ['a.js'] })).outcome)).toMatch(/cambió/)
    expect(ran()).toBe(false)
  })

  it('la de otra acción tampoco, ni la de un comando en otra orden', async () => {
    marker()
    const { preview } = await propose('node a.js')
    for (const [request, action] of [['node a.js', 'hacer-push'], ['node a.js', 'inventada']] as const) {
      const attempt = job(request, [approval(preview, action)])
      failed(await work().execute(attempt.value))
      expect(attempt.used).toEqual([])
    }
    const edit = job('node a.js', [approval(preview)])
    edit.value.order.request = 'cambia algo'
    failed(await work().execute(edit.value))
    expect(ran()).toBe(false)
  })
})

describe('/ejecutar · ejecución', () => {
  it('los argumentos llegan literales, sin consola', async () => {
    put('args.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n')
    const { outcome } = await both('node args.js "a b" \'c"d\' %PATH% "x&y|z" $HOME * "" C:\\x\\')
    done(outcome)
    expect(JSON.parse(output())).toEqual(['a b', 'c"d', '%PATH%', 'x&y|z', '$HOME', '*', '', 'C:\\x\\'])
  })

  it('el programa no hereda los secretos ni las variables de Kairo', async () => {
    const secret = [
      'SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'n8n_token', 'ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_X', 'KAIRO_X',
      'npm_config_x', 'INIT_CWD', 'GIT_DIR',
    ]
    for (const name of secret) vi.stubEnv(name, 'secreto')
    vi.stubEnv('NORMAL_DE_LA_PERSONA', 'si')
    vi.stubEnv('PATH', [join(project, 'bin'), join(base, 'node_modules', '.bin'), process.env.PATH ?? ''].join(delimiter))
    put('env.js', 'process.stdout.write(JSON.stringify(process.env))\n')
    done((await both('node env.js')).outcome)
    const env = JSON.parse(output()) as Record<string, string>
    const names = Object.keys(env).map((name) => name.toUpperCase())
    for (const name of secret) expect(names).not.toContain(name.toUpperCase())
    expect(env.NORMAL_DE_LA_PERSONA).toBe('si')
    expect(env.NO_COLOR).toBe('1')
    const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
    expect(path).not.toContain(base)
    expect(path).not.toMatch(/node_modules[\\/]\.bin/)
  })

  it('la salida se queda en el equipo: no va en el resultado, el historial ni la aprobación', async () => {
    put('habla.js', "console.log('CONTENIDO-' + 'PRIVADO'); console.error('ERROR-' + 'PRIVADO'); process.exit(3)\n")
    const { outcome, preview } = await both('node habla.js')
    const result = failed(outcome)
    expect(result).toBe('El comando terminó mal. Mira la salida con /salida 11111111 en el equipo que lo ejecutó.')
    expect(JSON.stringify([result, history, preview])).not.toMatch(/CONTENIDO-PRIVADO|ERROR-PRIVADO/)
    expect(log()).toContain('CONTENIDO-PRIVADO')
    expect(log()).toContain('ERROR-PRIVADO')
    expect(log()).toContain('Comando: node habla.js')
    expect(log()).toContain('Código de salida: 3')
  })

  it('si termina bien lo dice', async () => {
    expect(done((await both('node -v')).outcome)).toBe(
      'El comando terminó bien. Mira la salida con /salida 11111111 en el equipo que lo ejecutó.',
    )
    expect(output()).toContain(process.version)
    if (!windows) expect(statSync(logFile()).mode & 0o777).toBe(0o600)
  })

  it('una salida enorme se queda con lo último', async () => {
    put('mucho.js', "process.stdout.write('PRINCIPIO' + 'x'.repeat(3 * 1024 * 1024) + 'FINAL')\n")
    done((await both('node mucho.js')).outcome)
    expect(statSync(logFile()).size).toBeLessThan(2 * 1024 * 1024 + 1000)
    expect(log()).toContain('se cortó')
    expect(log()).not.toContain('PRINCIPIO')
    expect(log().endsWith('FINAL')).toBe(true)
  })

  it('guarda solo las 50 salidas más recientes', async () => {
    const folder = join(base, 'datos', 'salidas')
    mkdirSync(folder, { recursive: true })
    for (let n = 0; n < 55; n += 1) {
      const file = join(folder, `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}.log`)
      writeFileSync(file, 'vieja')
      utimesSync(file, 1000 + n, 1000 + n)
    }
    done((await both('node -v')).outcome)
    const left = readdirSync(folder).sort()
    expect(left).toHaveLength(50)
    expect(left).toContain(`${ORDER}.log`)
    expect(left).not.toContain('00000000-0000-4000-8000-000000000005.log')
    expect(left).toContain('00000000-0000-4000-8000-000000000006.log')
  })

  it('si no se puede guardar la salida, lo dice sin cambiar el resultado', async () => {
    put('salidas', 'ocupado', join(base, 'datos'))
    expect(done((await both('node -v')).outcome)).toMatch(/terminó bien.*no se pudo guardar/i)
  })

  it('un identificador que no es un UUID no forma una ruta', () => {
    expect(saveOutput(join(base, 'datos'), '../../fuera', 'x', Buffer.alloc(0))).toBe(false)
    expect(existsSync(join(base, 'fuera.log'))).toBe(false)
  })

  it('al pasar el límite mata también a los nietos', async () => {
    const { pid } = spawner(false)
    const { preview } = await propose('node padre.js')
    const { outcome } = await run('node padre.js', preview, { commandTimeoutMs: 4000 })
    expect(failed(outcome)).toMatch(/tiempo máximo/)
    expect(pid()).toBeGreaterThan(0)
    await until(() => !alive(pid()))
    expect(log()).toContain('padre en marcha')
  })

  it('al abortarse mata el árbol, guarda la salida y lanza', async () => {
    const { pid } = spawner(false)
    const { preview } = await propose('node padre.js')
    const stop = new AbortController()
    const running = run('node padre.js', preview, {}, stop.signal)
    const rejected = expect(running).rejects.toThrow()
    await until(() => pid() > 0)
    stop.abort()
    await rejected
    await until(() => !alive(pid()))
    expect(log()).toContain('padre en marcha')
  })

  it('un nieto que conserva la salida abierta no deja colgada la orden', async () => {
    const { pid } = spawner(true)
    const { outcome } = await both('node padre.js')
    done(outcome)
    expect(pid()).toBeGreaterThan(0)
    expect(output()).toContain('padre en marcha')
  })
})

describe('/ejecutar · lo que corre sin que se vea', () => {
  const pkg = (scripts: Record<string, string>) => put('package.json', JSON.stringify({ name: 'juguete', version: '1.0.0', scripts }))
  const names = (preview: Preview) => preview.guiones.map((each) => each.nombre)
  const warnings = (preview: Preview) => preview.avisos.slice(2).join('\n')

  it.each(['npm run -- test', 'npm -- run test', 'npm run test -- --x', 'npm -- test'])('muestra el guion tras «--»: %s', async (command) => {
    pkg({ test: 'b' })
    expect(names((await propose(command)).preview)).toEqual(['test'])
  })

  it.each<[string, Record<string, string>, string[]]>([
    ['npm start', { prestart: 'a', poststart: 'b' }, ['start']],
    ['npm test', { pretest: 'a' }, ['test']],
    ['npm run x', { postx: 'a' }, ['x']],
    ['npm restart', { prerestart: 'a', stop: 'b' }, ['start']],
    ['npm restart', { start: 'b' }, ['stop']],
  ])('avisa si falta el guion principal: %s %j', async (command, scripts, missing) => {
    pkg(scripts)
    const shown = warnings((await propose(command)).preview)
    for (const name of missing) expect(shown).toContain(`No hay un guion «${name}»`)
  })

  it.each(['yarnpkg', 'pnpx', 'bunx', 'corepack'])('%s no deja saber qué corre', async (name) => {
    const tools = join(base, 'herramientas')
    const file = put(windows ? `${name}.exe` : name, '#!/bin/sh\n', tools)
    if (!windows) chmodSync(file, 0o755)
    vi.stubEnv('PATH', tools)
    expect(warnings((await propose(`${name} x`)).preview)).toContain('guiones')
  })

  it.each(['node --run test', 'node --run=test'])('%s tampoco', async (command) => {
    pkg({ test: 'b' })
    expect(warnings((await propose(command)).preview)).toContain('guiones')
  })

  it.each(['npm test', 'npx algo'])('avisa de cada .npmrc sin mostrar su contenido: %s', async (command) => {
    pkg({ test: 'b' })
    const own = put('.npmrc', '//registro/:_authToken=SECRETO-UNO\n')
    const above = put('.npmrc', 'script-shell=SECRETO-DOS\n', base)
    const { preview } = await propose(command)
    const shown = warnings(preview)
    for (const file of [own, above]) {
      expect(shown).toContain(file)
      expect(shown).toContain(sha256(readFileSync(file, 'utf8')))
    }
    expect(shown).toContain('qué guiones y qué consola')
    expect(JSON.stringify(preview)).not.toContain('SECRETO')
  })

  it('el .npmrc personal no se anota', async () => {
    const home = join(base, 'proyectos')
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    pkg({ test: 'b' })
    put('.npmrc', 'x=1\n', home)
    expect(warnings((await propose('npm test')).preview)).not.toContain(join(home, '.npmrc'))
  })

  it('si un .npmrc cambia tras la propuesta, no se ejecuta', async () => {
    pkg({ test: 'node -v' })
    put('.npmrc', 'a=1\n', base)
    const { preview } = await propose('npm test')
    put('.npmrc', 'a=2\n', base)
    const applied = await run('npm test', preview)
    expect(failed(applied.outcome)).toMatch(/cambió/)
    expect(applied.used).toEqual([])
  })

  it('un .npmrc que no se puede leer se dice', async () => {
    pkg({ test: 'b' })
    mkdirSync(join(project, '.npmrc'))
    expect(warnings((await propose('npm test')).preview)).toContain('No pude leer')
  })

  it('con muchos .npmrc no se pasa del máximo de avisos y todos cuentan', async () => {
    const levels = Array.from({ length: 25 }, (_, n) => join(base, ...Array.from({ length: n + 1 }, () => 'n')))
    const parent = levels.at(-1) ?? base
    project = join(parent, 'juguete')
    mkdirSync(project, { recursive: true })
    values.set('carpetas', JSON.stringify([parent]))
    pkg({ test: 'node -v' })
    for (const folder of levels) put('.npmrc', 'a=1\n', folder)
    const { outcome, preview } = await propose('npm test')
    expect(outcome).toEqual({ kind: 'espera_aprobacion' })
    expect(preview.avisos.length).toBeLessThanOrEqual(20)
    // El más lejano no cabe con nombre propio, pero su cambio se nota.
    put('.npmrc', 'a=2\n', levels[0])
    expect(failed((await run('npm test', preview)).outcome)).toMatch(/cambió/)
  })

  it.runIf(windows)('un guion de npm no ejecuta un programa plantado en el proyecto', async () => {
    vi.stubEnv('NoDefaultCurrentDirectoryInExePath', undefined)
    put('whoami.cmd', '@echo off\r\necho x > testigo\r\n')
    pkg({ quien: 'whoami' })
    done((await both('npm run quien')).outcome)
    expect(existsSync(join(project, 'testigo'))).toBe(false)
  })

  it.runIf(windows)('sustituye la variable heredada, escrita como sea', async () => {
    vi.stubEnv('nodefaultcurrentdirectoryinexepath', '0')
    put('env.js', 'process.stdout.write(JSON.stringify(process.env))\n')
    done((await both('node env.js')).outcome)
    const found = Object.entries(JSON.parse(output()) as Record<string, string>).filter(
      ([name]) => name.toUpperCase() === 'NODEFAULTCURRENTDIRECTORYINEXEPATH',
    )
    expect(found).toEqual([['NoDefaultCurrentDirectoryInExePath', '1']])
  })
})
