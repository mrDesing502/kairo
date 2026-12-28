import { createClient } from '@supabase/supabase-js'
import { execSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { queueClient } from '../../apps/cli/dist/queue-client.js'
import { createOrder, createSupabaseQueue, payloadHash } from '../../packages/core/dist/index.js'

const CLI = fileURLToPath(new URL('../../apps/cli/dist/index.js', import.meta.url))
const email = `e2e-${randomUUID()}@example.com`
const password = randomUUID()
const signIn = ['/entrar', email, password]
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const data = mkdtempSync(join(tmpdir(), 'kairo-e2e-'))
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

/** Un proceso real de la CLI con las órdenes por tubería. */
function run(apiUrl, lines) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--equipo', 'pc', '--datos', data, '--sin-trabajo'], {
      env: { ...process.env, SUPABASE_URL: apiUrl, SUPABASE_PUBLISHABLE_KEY: key },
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

/** Un equipo con su propia sesión. */
async function device() {
  const client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
  const { error } = await client.auth.signInWithPassword({ email, password })
  if (error) throw new Error(`No pude entrar: ${error.message}`)
  return createSupabaseQueue(queueClient(client))
}

beforeAll(async () => {
  const local = localSupabase()
  url = local.apiUrl
  key = local.publicKey
  admin = createClient(url, local.adminKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data: created, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw new Error(`No pude crear el usuario temporal: ${error.message}`)
  userId = created.user.id
})

afterAll(async () => {
  rmSync(data, { recursive: true, force: true })
  if (userId) await admin.auth.admin.deleteUser(userId)
})

describe('cola de órdenes con el Supabase local', () => {
  it('dos reclamos simultáneos dan una sola ejecución', async () => {
    const [pc, mac] = [await device(), await device()]
    for (let round = 0; round < 20; round += 1) {
      const order = createOrder(
        { type: 'trabajo', request: `vuelta ${round}` },
        { id: randomUUID(), createdAt: new Date().toISOString() },
      )
      await pc.create(order)
      const claims = await Promise.all([pc.claim('pc', ['claude']), mac.claim('mac', ['claude'])])
      const won = claims.filter((claim) => claim !== null)
      expect(won).toHaveLength(1)
      expect(won[0].order.id).toBe(order.id)
      await pc.finish(order.id, won[0].claimToken, 'hecha', null)
    }
    const spare = createOrder({ type: 'trabajo', request: 'sobra' }, { id: randomUUID(), createdAt: new Date().toISOString() })
    await pc.create(spare)
    expect(await mac.cancel(spare.id)).toBe(false)
  })

  it('crear sin red, reconectar, reclamar, pedir aprobación, aprobar y usar', async () => {
    const request = 'escribe a Ana sobre la reunión'
    const offline = await run('http://127.0.0.1:9', [...signIn, `/pedir correo: ${request}`, '/ordenes'])
    expect(offline).toContain('Orden anotada')
    expect(offline).toContain('Por enviar')
    expect(offline).not.toContain(password)

    const online = await run(url, [...signIn, '/sync', '/ordenes', '/estado'])
    expect(online).not.toContain('Por enviar')
    expect(online).not.toContain('Órdenes por enviar')
    expect(online).toContain('en_cola')

    const worker = await device()
    const first = await worker.claim('pc', ['claude', 'n8n'])
    expect(first.order).toMatchObject({ request, type: 'correo', status: 'en_curso', claimedBy: 'pc' })

    const action = 'correo-enviar'
    // Claves desordenadas: jsonb las reordena y la firma debe seguir coincidiendo.
    const preview = { para: 'ana@example.com', asunto: 'Reunión', cuerpo: 'Hola\nNos vemos a las 9. ñ 😀', n: 1.5 }
    const hash = payloadHash(action, preview, sha256)
    await worker.requestApproval({
      id: randomUUID(), orderId: first.order.id, claimToken: first.claimToken, action, preview, payloadHash: hash,
    })
    const [approval] = await worker.approvals()

    const approved = await run(url, [...signIn, '/aprobar', 'sí', '/ordenes'])
    expect(approved).toContain('Nos vemos a las 9. ñ 😀')
    expect(approved).toContain('ana@example.com')
    expect(approved).toContain('Aprobada')

    const second = await worker.claim('pc', ['claude', 'n8n'])
    expect(second.order.id).toBe(first.order.id)
    await expect(worker.useApproval(approval.id, first.claimToken, hash)).rejects.toMatchObject({ rejection: 'reserva' })
    await worker.useApproval(approval.id, second.claimToken, hash)
    await expect(worker.useApproval(approval.id, second.claimToken, hash)).rejects.toMatchObject({ rejection: 'aprobacion' })
    await worker.renew(second.order.id, second.claimToken)
    await worker.finish(second.order.id, second.claimToken, 'hecha', 'enviado')

    const done = await run(url, [...signIn, '/ordenes'])
    expect(done).toContain('resultado: enviado')
  })
})
