// Pedir desde la CLI, preparar con un Claude falso, ver el diff, aprobar y encontrar el cambio aplicado.
// Después, commit y push a un remoto local, sin Claude.
import { createClient } from '@supabase/supabase-js'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { queueClient } from '../../apps/cli/dist/queue-client.js'
import { createProjectWork, createSqliteStore, createWorker } from '../../packages/agent/dist/index.js'
import { createSupabaseQueue } from '../../packages/core/dist/index.js'

const CLI = fileURLToPath(new URL('../../apps/cli/dist/index.js', import.meta.url))
const email = `e2e-${randomUUID()}@example.com`
const password = randomUUID()
const signIn = ['/entrar', email, password]
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-e2e-obra-')))
const data = join(base, 'datos')
const project = join(base, 'proyectos', 'juguete')
const gitEnv = { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
let url
let key
let admin
let userId

/** Lee URL y claves del Supabase local sin imprimirlas. */
function localSupabase() {
  const output = execSync('npx supabase status -o env', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const values = Object.fromEntries([...output.matchAll(/^([A-Z_]+)="?([^"\r\n]*)"?/gm)].map((m) => [m[1], m[2]]))
  const apiUrl = values.API_URL
  if (!apiUrl || !['127.0.0.1', 'localhost'].includes(new URL(apiUrl).hostname)) {
    throw new Error('La prueba completa solo corre contra el Supabase local.')
  }
  return { apiUrl, publicKey: values.PUBLISHABLE_KEY ?? values.ANON_KEY, adminKey: values.SECRET_KEY ?? values.SERVICE_ROLE_KEY }
}

const git = (...args) => execFileSync('git', ['-C', project, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } })

/** Un proceso real de la CLI con las órdenes por tubería. */
function cli(lines) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--equipo', 'pc', '--datos', data, '--sin-trabajo'], {
      env: { ...process.env, SUPABASE_URL: url, SUPABASE_PUBLISHABLE_KEY: key },
      timeout: 60_000,
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(output) : reject(new Error(`CLI salió con ${code}:\n${output}`))))
    child.stdin.end([...lines, '/salir', ''].join('\n'))
  })
}

/** Un Claude falso que edita pasando por el permiso, como el real. */
async function greet({ tools }) {
  const edit = tools.authorize('Write', { file_path: 'saludo.txt', content: 'buenas\n' })
  if (!edit.allow) throw new Error(edit.reason)
  writeFileSync(edit.input.file_path, edit.input.content)
  return { ok: true, text: 'Cambié el saludo.' }
}

const atLimit = async () => ({ ok: false, reason: 'limite', detail: 'Límite.' })

/** El ejecutor real hasta que anote `mark`; solo Claude es falso. */
async function work(mark, run = greet) {
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error } = await client.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`No pude entrar: ${error.message}`)
  const store = createSqliteStore(join(data, 'kairo.sqlite'))
  const seen = []
  const history = { add: (entry) => seen.push(`${entry.action} ${entry.outcome}`) }
  const { execute } = createProjectWork({
    local: store.local,
    dataFolder: data,
    history,
    sha256,
    gitEnv,
    tempDir: base,
    run,
    // Solo la prueba: la CLI nunca admite un remoto local.
    allowLocalRemote: true,
  })
  const worker = createWorker({
    queue: createSupabaseQueue(queueClient(client)),
    device: 'pc',
    capabilities: ['claude'],
    execute,
    sha256,
    history,
  })
  worker.start()
  try {
    const limit = Date.now() + 40_000
    while (!seen.includes(mark)) {
      if (Date.now() > limit) throw new Error(`No llegó «${mark}»:\n${seen.join('\n')}`)
      await sleep(100)
    }
  } finally {
    await worker.stop()
    store.close()
  }
}

beforeAll(async () => {
  mkdirSync(project, { recursive: true })
  writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '[user]\n name = Prueba\n email = p@example.com\n[core]\n autocrlf = true\n')
  git('init', '-q', '-b', 'main')
  writeFileSync(join(project, 'saludo.txt'), 'hola\r\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'inicio')

  const local = localSupabase()
  url = local.apiUrl
  key = local.publicKey
  admin = createClient(url, local.adminKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw new Error(`No pude crear el usuario temporal: ${error.message}`)
  userId = created.user.id
})

afterAll(async () => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  if (userId) await admin.auth.admin.deleteUser(userId)
})

/** Todo lo del proyecto, con `.git`. */
const snapshot = () =>
  Object.fromEntries(
    readdirSync(project, { withFileTypes: true, recursive: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .map((path) => [path, readFileSync(path).toString('base64')]),
  )

describe('trabajo en un proyecto con el Supabase local', () => {
  it('rechazar no deja nada en el proyecto', async () => {
    const before = [git('status', '--porcelain'), git('rev-parse', 'HEAD'), snapshot()]
    await cli([`/carpetas agregar ${join(base, 'proyectos')}`, 'sí', ...signIn, '/pedir @juguete cambia el saludo', '/sync'])
    await work('aprobacion-pedida en espera')
    expect(await cli([...signIn, '/rechazar'])).toContain('Rechazada')
    expect([git('status', '--porcelain'), git('rev-parse', 'HEAD'), snapshot()]).toEqual(before)
  })

  it('con Claude en su límite la orden vuelve a la cola media hora y las tareas siguen', async () => {
    await cli([...signIn, '/pedir @juguete otra cosa', '/sync'])
    await work('orden-devuelta en_cola', atLimit)
    const after = await cli([...signIn, '/ordenes', 'anota regar las plantas', 'mis tareas'])
    expect(after).toMatch(/en_cola .* otra cosa · espera hasta \d\d:\d\d/)
    expect(after).toContain('regar las plantas')
  })

  it('pedir, ver el diff, aprobar y encontrar el cambio aplicado sin commit', async () => {
    const head = git('rev-parse', 'HEAD')
    const asked = await cli([...signIn, '/pedir @juguete cambia el saludo', '/sync'])
    expect(asked).toContain('Orden anotada')

    await work('aprobacion-pedida en espera')
    expect(readFileSync(join(project, 'saludo.txt'), 'utf8')).toBe('hola\r\n')

    const approved = await cli([...signIn, '/aprobar', 'sí'])
    expect(approved).toContain('Diff completo:')
    expect(approved).toContain('| -hola')
    expect(approved).toContain('| +buenas')
    expect(approved).toContain('Aprobada')

    await work('orden-terminada hecha')
    expect(readFileSync(join(project, 'saludo.txt'), 'utf8')).toBe('buenas\r\n')
    expect(git('rev-parse', 'HEAD')).toBe(head)
    expect(git('status', '--porcelain')).toContain('saludo.txt')
    expect(await cli([...signIn, '/ordenes'])).toContain('Quedan sin commit')
  })
})

const neverClaude = async () => {
  throw new Error('Un commit o un push no llaman a Claude.')
}

describe('commit y push con el Supabase local', () => {
  it('/commit, /aprobar, /push y /aprobar dejan la rama en el remoto', async () => {
    const remote = join(base, 'remoto.git')
    git('init', '-q', '--bare', '-b', 'main', remote)
    git('remote', 'add', 'origin', remote)
    git('push', '-q', 'origin', 'main')
    git('checkout', '-q', '-b', 'feature/saludo')
    const head = git('rev-parse', 'HEAD')

    expect(await cli([...signIn, '/commit @juguete feat: saluda por la tarde', '/sync'])).toContain('Orden anotada')
    await work('aprobacion-pedida en espera', neverClaude)
    expect(git('rev-parse', 'HEAD')).toBe(head)
    const commit = await cli([...signIn, '/aprobar', 'sí'])
    expect(commit).toContain('| feat: saluda por la tarde')
    expect(commit).toContain('| +buenas')
    expect(commit).toContain('Aprobada')
    await work('orden-terminada hecha', neverClaude)
    expect(git('rev-parse', 'HEAD^')).toBe(head)
    expect(git('log', '-1', '--format=%s').trim()).toBe('feat: saluda por la tarde')
    expect(git('status', '--porcelain')).toBe('')

    expect(await cli([...signIn, '/push @juguete', '/sync'])).toContain('Orden anotada')
    await work('aprobacion-pedida en espera', neverClaude)
    const push = await cli([...signIn, '/aprobar', 'sí'])
    expect(push).toContain('feat: saluda por la tarde')
    expect(push).toContain('la rama no existe todavía')
    expect(push).toContain('Aprobada')
    await work('orden-terminada hecha', neverClaude)
    expect(git('--git-dir', remote, 'rev-parse', 'refs/heads/feature/saludo')).toBe(git('rev-parse', 'HEAD'))
  })
})
