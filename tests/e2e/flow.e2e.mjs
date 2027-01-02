// El flujo de trabajo completo: la app de la CLI contra el Supabase local, con el ejecutor, git y npm de
// verdad. Solo Claude es falso, y el remoto es un repositorio local.
import { createClient } from '@supabase/supabase-js'
import { execFileSync, execSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { URL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../apps/cli/dist/app.js'
import { createCloud } from '../../apps/cli/dist/cloud.js'
import { queueClient } from '../../apps/cli/dist/queue-client.js'
import { createWorkControl } from '../../apps/cli/dist/work.js'
import { createProjectWork, createSessionKey, createSqliteStore, createWorker } from '../../packages/agent/dist/index.js'
import { createClock, createSupabaseQueue } from '../../packages/core/dist/index.js'

const email = `e2e-flujo-${randomUUID()}@example.com`
const password = randomUUID()
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-e2e-flujo-')))
const data = join(base, 'datos')
const projects = join(base, 'proyectos')
const gitEnv = { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
let url
let key
let admin
let userId
/** El modelo de cada llamada al Claude falso. */
const models = []
let running = null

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

const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: { ...process.env, ...gitEnv } })

/** Un proyecto con su guion de pruebas, en una rama de trabajo y con un remoto bare. */
function createProject(name, test = 'node -e "process.exit(0)"') {
  const project = join(projects, name)
  const remote = join(base, `${name}.git`)
  mkdirSync(project, { recursive: true })
  git(project, 'init', '-q', '-b', 'main')
  writeFileSync(join(project, 'saludo.txt'), 'hola\n')
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name, scripts: { test } }))
  git(project, 'add', '-A')
  git(project, 'commit', '-q', '-m', 'inicio')
  git(project, 'init', '-q', '--bare', '-b', 'main', remote)
  git(project, 'remote', 'add', 'origin', remote)
  git(project, 'push', '-q', 'origin', 'main')
  git(project, 'checkout', '-q', '-b', 'feature/saludo')
  return { project, remote }
}

/** Un Claude falso que edita pasando por el permiso, como el real. */
async function claude({ tools, model }) {
  models.push(model)
  const content = `buenas ${models.length}\n`
  const edit = tools.authorize('Write', { file_path: 'saludo.txt', content })
  if (!edit.allow) throw new Error(edit.reason)
  writeFileSync(edit.input.file_path, edit.input.content)
  return { ok: true, text: 'Cambié el saludo.' }
}

/** Abre Kairo como lo arma la CLI (`index.ts`) y entra. */
async function open() {
  const store = createSqliteStore(join(data, 'kairo.sqlite'))
  const clock = createClock('pc', Date.now, (await store.lastStamp()) ?? undefined)
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const cloud = createCloud({ client, url, store, clock, outbox: store.outbox })
  const queue = createSupabaseQueue(queueClient(client))
  const sessionKey = createSessionKey()
  const project = createProjectWork({
    local: store.local,
    dataFolder: data,
    history: store.history,
    sha256,
    run: claude,
    sessionKey,
    gitEnv,
    tempDir: base,
    // Solo la prueba: la CLI nunca admite un remoto local.
    allowLocalRemote: true,
  })
  const work = createWorkControl({
    sweep: project.sweep,
    build: (note) =>
      createWorker({
        queue,
        device: 'pc',
        capabilities: ['claude'],
        execute: project.execute,
        sha256,
        history: {
          add(entry) {
            store.history.add(entry)
            note(entry)
          },
        },
      }),
  })
  const app = createApp({
    store, local: store.local, clock, cloud, queue, outbox: store.outbox, sha256, device: 'pc', now: () => new Date(),
    newId: randomUUID, history: store.history, dataFolder: data, work, sessionKey,
  })
  const say = async (line) => (await app.handle(line)).text
  await say('/entrar')
  await say(email)
  expect(await say(password)).toContain('Entraste')

  const kairo = {
    say,
    /** Tics hasta que Kairo diga `text`. */
    async until(text) {
      let seen = ''
      const limit = Date.now() + 60_000
      while (!seen.includes(text)) {
        if (Date.now() > limit) throw new Error(`No llegó «${text}»:\n${seen}`)
        const shown = await app.tick()
        if (shown) seen += `${shown}\n`
        else await sleep(200)
      }
      return seen
    },
    async close() {
      running = null
      await app.close()
      await cloud.signOut()
      store.close()
    },
  }
  running = kairo
  return kairo
}

const remoteHead = ({ project, remote }) => git(project, '--git-dir', remote, 'rev-parse', 'refs/heads/feature/saludo').trim()
const remoteBranches = ({ project, remote }) => git(project, '--git-dir', remote, 'branch', '--list', 'feature/saludo')
const head = ({ project }) => git(project, 'rev-parse', 'HEAD').trim()
const greeting = ({ project }) => readFileSync(join(project, 'saludo.txt'), 'utf8')

beforeAll(async () => {
  mkdirSync(projects, { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(gitEnv.GIT_CONFIG_GLOBAL, '[user]\n name = Prueba\n email = p@example.com\n[core]\n autocrlf = false\n')

  const local = localSupabase()
  url = local.apiUrl
  key = local.publicKey
  admin = createClient(url, local.adminKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw new Error(`No pude crear el usuario temporal: ${error.message}`)
  userId = created.user.id

  const kairo = await open()
  await kairo.say(`/carpetas agregar ${projects}`)
  await kairo.say('sí')
  await kairo.close()
})

// Si una prueba falla a mitad, el ejecutor no debe seguir vivo.
afterEach(() => running?.close())

afterAll(async () => {
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  if (userId) await admin.auth.admin.deleteUser(userId)
})

describe('flujo de trabajo con el Supabase local', { timeout: 240_000 }, () => {
  it('va de la frase al commit en el remoto, cerrando y reabriendo a mitad', async () => {
    const toy = createProject('juguete')
    const start = head(toy)
    let kairo = await open()

    expect(await kairo.say('Kairo, en juguete, cambia el saludo')).toContain('Orden anotada')
    const change = await kairo.until('¿Aprobar?')
    expect(change).toContain('| +buenas')
    expect(greeting(toy)).toBe('hola\n')

    // Se cierra con la aprobación a la vista: al volver, la muestra otra vez.
    await kairo.close()
    kairo = await open()
    await kairo.until('¿Aprobar?')
    expect(await kairo.say('sí')).toContain('Aprobada')
    await kairo.until('¿Corro `npm test`?')
    expect(greeting(toy)).toMatch(/^buenas/)

    // Y otra vez entre un paso y el siguiente.
    await kairo.close()
    kairo = await open()
    await kairo.until('¿Corro `npm test`?')
    expect(await kairo.say('sí')).toContain('Orden anotada')
    expect(await kairo.until('¿Aprobar?')).toContain('npm')
    await kairo.say('sí')
    expect(await kairo.until('¿Hago el commit')).toContain('Las pruebas pasaron.')
    expect(head(toy)).toBe(start)

    await kairo.say('sí')
    await kairo.until('¿Aprobar?')
    await kairo.say('sí')
    await kairo.until('¿Subo la rama?')
    expect(git(toy.project, 'log', '-1', '--format=%s').trim()).toBe('cambia el saludo')
    expect(git(toy.project, 'rev-parse', 'HEAD^').trim()).toBe(start)
    expect(remoteBranches(toy)).toBe('')

    await kairo.say('sí')
    await kairo.until('¿Aprobar?')
    expect(remoteBranches(toy)).toBe('')
    await kairo.say('sí')
    await kairo.until('Trabajo terminado.')
    expect(remoteHead(toy)).toBe(head(toy))
    expect(await kairo.say('cómo va el trabajo')).toContain('No hay ningún trabajo')
    await kairo.close()
  })

  it('un guion de pruebas que falla detiene el flujo', async () => {
    const toy = createProject('roto', 'node -e "process.exit(1)"')
    const start = head(toy)
    const kairo = await open()

    await kairo.say('en roto, cambia el saludo')
    await kairo.until('¿Aprobar?')
    await kairo.say('sí')
    await kairo.until('¿Corro `npm test`?')
    await kairo.say('sí')
    await kairo.until('¿Aprobar?')
    await kairo.say('sí')
    const stopped = await kairo.until('Las pruebas fallaron')
    expect(stopped).toContain('/salida ')
    expect(stopped).not.toContain('¿Hago el commit')
    expect(head(toy)).toBe(start)
    expect(await kairo.say('sigue con el trabajo')).toContain('Ojo: las pruebas fallaron.')
    expect(await kairo.say('no')).toContain('sin commit')
    expect(head(toy)).toBe(start)
    await kairo.close()
  })

  it('«con Opus» llega a Claude una sola vez', async () => {
    createProject('modelo')
    const kairo = await open()
    const before = models.length

    await kairo.say('en modelo, cambia el saludo con Opus')
    await kairo.until('¿Aprobar?')
    expect(await kairo.say('deja el trabajo')).toContain('Dejé el trabajo')
    await kairo.say('en modelo, cambia el saludo')
    await kairo.until('¿Aprobar?')
    expect(await kairo.say('deja el trabajo')).toContain('Dejé el trabajo')
    expect(models.slice(before)).toEqual(['opus', 'sonnet'])
    await kairo.close()
  })
})
