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
const FULL = 'Estoy ingresando a su agenda'
const email = `e2e-${randomUUID()}@example.com`
const password = randomUUID()
// El día tiene que ser el de hoy: el servidor solo deja reclamar hoy ± 1.
const today = new Date().toLocaleDateString('en-CA')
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

/** Un proceso real de la CLI, con carpeta propia, hora simulada y las órdenes por tubería. */
function run(device, lines) {
  const data = mkdtempSync(join(tmpdir(), 'kairo-e2e-'))
  folders.push(data)
  return new Promise((resolve, reject) => {
    const args = [CLI, '--equipo', device, '--datos', data, '--ahora', `${today}T07:00`, '--sin-trabajo']
    const child = spawn(process.execPath, args, {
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

describe('el saludo del día con el Supabase local', () => {
  it('el primer equipo saluda completo y el segundo, breve', async () => {
    const start = ['/entrar', email, password, '/iniciar-dia']
    const pc = await run('pc', start)
    const phone = await run('telefono', start)
    expect(pc).toContain(`Buenos días, señor. ${FULL}`)
    expect(phone).toContain('Buenos días, señor.')
    expect(phone).not.toContain(FULL)
    expect(pc + phone).not.toContain('Aviso:')
    expect(pc + phone).not.toContain(password)
  })
})
