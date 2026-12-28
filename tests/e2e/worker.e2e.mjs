import { createClient } from '@supabase/supabase-js'
import { execFileSync, execSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { queueClient } from '../../apps/cli/dist/queue-client.js'
import { createOrder, createSupabaseQueue } from '../../packages/core/dist/index.js'

const CHILD = fileURLToPath(new URL('./worker-child.mjs', import.meta.url))
const email = `e2e-${randomUUID()}@example.com`
const password = randomUUID()
const data = mkdtempSync(join(tmpdir(), 'kairo-e2e-'))
const children = new Set()
let url
let key
let admin
let userId
let queue
let database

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

/** Como si hubieran pasado los 2 minutos: solo se puede con acceso directo a la base local. */
function expire(orderId) {
  const sql = `update public.orders set lease_until = now() - interval '1 second' where user_id = '${userId}' and id = '${orderId}'`
  execFileSync('docker', ['exec', database, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql], { stdio: 'ignore' })
}

function start(device, file, hang = 'no') {
  const child = spawn(process.execPath, [CHILD, device, hang], {
    env: { ...process.env, SUPABASE_URL: url, SUPABASE_KEY: key, E2E_EMAIL: email, E2E_PASSWORD: password, E2E_FILE: file },
  })
  children.add(child)
  let output = ''
  child.stdout.on('data', (chunk) => (output += chunk))
  child.stderr.on('data', (chunk) => (output += chunk))
  return {
    /** Espera a que la línea haya salido al menos `times` veces. */
    async waitFor(mark, times = 1) {
      const limit = Date.now() + 30_000
      while (output.split(mark).length - 1 < times) {
        if (child.exitCode !== null || Date.now() > limit) throw new Error(`No llegó «${mark}»:\n${output}`)
        await sleep(50)
      }
    },
    kill: () => kill(child),
  }
}

async function kill(child) {
  children.delete(child)
  if (child.exitCode !== null) return
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.kill('SIGKILL')
  await closed
}

async function newOrder() {
  const order = createOrder(
    { type: 'correo', request: 'de juguete' },
    { id: randomUUID(), createdAt: new Date().toISOString() },
  )
  await queue.create(order)
  return order.id
}

const stateOf = async (id) => (await queue.orders()).find((each) => each.id === id)
const linesIn = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])

/** `claim_order` recoge las reservas vencidas; sin capacidades no se lleva ninguna de estas órdenes. */
const requeueExpired = async () => expect(await queue.claim('telefono', [])).toBeNull()

beforeAll(async () => {
  const local = localSupabase()
  url = local.apiUrl
  key = local.publicKey
  const config = readFileSync(new URL('../../supabase/config.toml', import.meta.url), 'utf8')
  database = `supabase_db_${/^project_id\s*=\s*"([\w-]+)"/m.exec(config)[1]}`
  admin = createClient(url, local.adminKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw new Error(`No pude crear el usuario temporal: ${error.message}`)
  userId = created.user.id
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const signedIn = await client.auth.signInWithPassword({ email, password })
  if (signedIn.error) throw new Error(`No pude entrar: ${signedIn.error.message}`)
  queue = createSupabaseQueue(queueClient(client))
})

afterEach(async () => {
  for (const child of [...children]) await kill(child)
  // Cada prueba empieza sin órdenes abiertas.
  for (const order of await queue.orders()) {
    if (!['hecha', 'fallida', 'cancelada'].includes(order.status)) await queue.cancel(order.id)
  }
})

afterAll(async () => {
  rmSync(data, { recursive: true, force: true })
  if (userId) await admin.auth.admin.deleteUser(userId)
})

describe('el ejecutor con procesos reales y el Supabase local', () => {
  it('si muere antes del efecto, al vencer la reserva vuelve a la cola', async () => {
    const file = join(data, 'antes.txt')
    const id = await newOrder()
    const first = start('pc', file, 'antes')
    await first.waitFor('ANTES')
    expect((await stateOf(id)).status).toBe('en_curso')
    await first.kill()
    expire(id)
    await requeueExpired()
    expect(await stateOf(id)).toMatchObject({ status: 'en_cola', effectStarted: false })
    expect(linesIn(file)).toEqual([])
  })

  it('si muere después del efecto queda por revisar y nadie lo repite', async () => {
    const file = join(data, 'despues.txt')
    const id = await newOrder()
    const first = start('pc', file, 'despues')
    await first.waitFor('HISTORIAL aprobacion-pedida')
    const [approval] = await queue.approvalsFor(id)
    await queue.resolveApproval(approval.id, true)
    await first.waitFor('DESPUES')
    await first.kill()
    expire(id)

    const second = start('pc', file)
    await second.waitFor('NADA', 2)
    expect(await stateOf(id)).toMatchObject({ status: 'por_revisar', effectStarted: true })
    expect(linesIn(file)).toEqual(['una'])
    expect(await queue.approvalsFor(id)).toMatchObject([{ status: 'usada' }])
  })

  it('preparada en la Mac y aprobada desde la PC, solo la ejecuta la Mac', async () => {
    const file = join(data, 'mac.txt')
    const id = await newOrder()
    const preparing = start('mac', file)
    await preparing.waitFor('HISTORIAL aprobacion-pedida')
    await preparing.kill()
    expect(await stateOf(id)).toMatchObject({ status: 'espera_aprobacion', device: 'mac' })
    const [approval] = await queue.approvalsFor(id)
    await queue.resolveApproval(approval.id, true)

    const pc = start('pc', file)
    await pc.waitFor('NADA', 2)
    expect((await stateOf(id)).status).toBe('en_cola')
    expect(linesIn(file)).toEqual([])
    await pc.kill()

    const mac = start('mac', file)
    await mac.waitFor('HISTORIAL orden-terminada hecha')
    expect(await stateOf(id)).toMatchObject({ status: 'hecha', result: 'escrita' })
    expect(linesIn(file)).toEqual(['una'])
  })
})
