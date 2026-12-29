import { createClient } from '@supabase/supabase-js'
import { execSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const CLI = fileURLToPath(new URL('../../apps/cli/dist/index.js', import.meta.url))
const email = `e2e-${randomUUID()}@example.com`
const password = randomUUID()
const folders = []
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

function folder() {
  const path = mkdtempSync(join(tmpdir(), 'kairo-e2e-'))
  folders.push(path)
  return path
}

/** Un proceso real de la CLI con las órdenes por tubería. */
function run(device, data, apiUrl, lines) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, '--equipo', device, '--datos', data, '--sin-trabajo'], {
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

const times = (text, part) => text.split(part).length - 1
const signIn = ['/entrar', email, password]

beforeAll(async () => {
  const local = localSupabase()
  url = local.apiUrl
  key = local.publicKey
  admin = createClient(url, local.adminKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true })
  if (error) throw new Error(`No pude crear el usuario temporal: ${error.message}`)
  userId = data.user.id
})

afterAll(async () => {
  for (const path of folders) rmSync(path, { recursive: true, force: true })
  if (userId) await admin.auth.admin.deleteUser(userId)
})

describe('dos equipos con el Supabase local', () => {
  it('lo anotado sin red aparece una sola vez en el otro', async () => {
    const pc = folder()
    const phone = folder()
    const title = 'revisar la prueba completa'

    const offline = await run('pc', pc, 'http://127.0.0.1:9', [...signIn, `anota ${title}`])
    expect(offline).toContain('Sin conexión')
    expect(offline).toContain(title)
    expect(offline).not.toContain(password)

    const before = await run('telefono', phone, url, [...signIn, '/lista'])
    expect(before).not.toContain(title)

    const online = await run('pc', pc, url, [...signIn, '/sync', '/estado'])
    expect(online).toContain('Pendientes de enviar: 0')

    expect(times(await run('telefono', phone, url, [...signIn, '/sync', '/lista']), title)).toBe(1)

    await run('pc', pc, url, [...signIn, '/sync'])
    expect(times(await run('telefono', phone, url, [...signIn, '/sync', '/sync', '/lista']), title)).toBe(1)
    expect(times(await run('pc', pc, url, ['/lista']), title)).toBe(1)
  })
})
