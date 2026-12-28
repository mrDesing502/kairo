// Prepara el n8n local de Kairo. Se puede repetir: no regenera secretos ni pisa la conexión con Google.
// Nunca imprime secretos ni los pasa como argumentos: van por archivo o por la entrada estándar.
import { execFileSync } from 'node:child_process'
import console from 'node:console'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { dataDir } from '../../packages/agent/src/config/paths.ts'

const CONTAINER = 'kairo-n8n'
const VOLUME = 'kairo-n8n-datos'
const BASE = 'http://127.0.0.1:5678'
const GOOGLE_ID = 'kairoGoogle00001'
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/drive.file',
].join(' ')

const here = fileURLToPath(new URL('.', import.meta.url))
const dir = join(dataDir(process.platform, process.env, homedir()), 'n8n')
const keyFile = join(dir, 'encryption.key')
const tokenFile = join(dir, 'token')

function docker(args, input) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    input,
    env: { ...process.env, KAIRO_N8N_DIR: dir },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

/** Ejecuta un guion dentro del contenedor y borra siempre su archivo temporal. */
function inContainer(script, input) {
  return docker(['exec', '-i', CONTAINER, 'sh', '-c', `umask 077; t=$(mktemp); trap 'rm -f "$t"' EXIT; ${script}`], input)
}

function volumeExists() {
  return docker(['volume', 'ls', '--quiet', '--filter', `name=${VOLUME}`]).split(/\s+/).includes(VOLUME)
}

function createSecret(file) {
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 })
}

async function ready() {
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      if ((await globalThis.fetch(`${BASE}/healthz/readiness`)).ok) return
    } catch {
      // Todavía está arrancando.
    }
    await sleep(2000)
  }
  throw new Error(`n8n no quedó listo. Mira «docker logs ${CONTAINER}».`)
}

/** Ids de las credenciales que ya existen (se exportan cifradas, no se descifran). */
function credentialIds() {
  const out = inContainer(
    'if n8n export:credentials --all --output="$t" >"$t.log" 2>&1; then cat "$t"; ' +
      'elif grep -q "No credentials found" "$t.log"; then echo "[]"; ' +
      'else cat "$t.log" >&2; rm -f "$t.log"; exit 1; fi; rm -f "$t.log"',
  )
  return new Set(JSON.parse(out.slice(out.indexOf('['))).map((credential) => credential.id))
}

function importCredentials(token) {
  const credentials = [
    {
      id: 'kairoToken000001',
      name: 'Token de Kairo',
      type: 'httpHeaderAuth',
      data: { name: 'X-Kairo-Token', value: token },
    },
  ]
  // La de Google solo se crea si falta: volver a importarla borraría la conexión del usuario.
  if (!credentialIds().has(GOOGLE_ID)) {
    credentials.push({
      id: GOOGLE_ID,
      name: 'Google de Kairo',
      type: 'googleOAuth2Api',
      data: { clientId: '', clientSecret: '', scope: SCOPES },
    })
  }
  try {
    inContainer('cat >"$t"; n8n import:credentials --input="$t" >/dev/null 2>&1', JSON.stringify(credentials))
  } catch {
    // Sin el error original: podría repetir lo que se le pasó.
    throw new Error('n8n no pudo importar las credenciales.')
  }
}

async function main() {
  mkdirSync(dir, { recursive: true })
  if (!existsSync(keyFile) && volumeExists()) {
    throw new Error(
      `Ya hay datos de n8n (volumen ${VOLUME}) pero falta ${keyFile}.\n` +
        'Restaura tu copia de la clave. No se genera otra: las credenciales guardadas quedarían ilegibles.',
    )
  }
  createSecret(keyFile)
  createSecret(tokenFile)

  console.log('Levantando n8n…')
  docker(['compose', '-f', join(here, 'docker-compose.yml'), 'up', '-d'])
  await ready()

  console.log('Importando credenciales y flujos…')
  importCredentials(readFileSync(tokenFile, 'utf8').trim())
  docker(['exec', CONTAINER, 'n8n', 'import:workflow', '--separate', '--input=/kairo/workflows'])
  const flows = readdirSync(join(here, 'workflows')).map((file) =>
    JSON.parse(readFileSync(join(here, 'workflows', file), 'utf8')),
  )
  for (const flow of flows) docker(['exec', CONTAINER, 'n8n', 'publish:workflow', `--id=${flow.id}`])

  // La activación hecha por la terminal solo se aplica al reiniciar.
  docker(['restart', CONTAINER])
  await ready()
  await checkFlows(flows.map((flow) => flow.nodes.find((node) => node.name === 'Webhook').parameters.path))

  console.log(`
Listo. n8n responde solo en este equipo.

AHORA, antes de visitar otras páginas: abre http://localhost:5678 y crea tu usuario.
Si ya lo creaste, inicia sesión. Si es la primera vez y pide iniciar sesión, no sigas: mira el paso 2 del README.

Token para Kairo (no lo compartas): ${tokenFile}
Clave de cifrado (haz una copia de respaldo): ${keyFile}
Después: conectar Google, explicado en infra/n8n/README.md`)
}

/** Sin token, cada flujo activo debe responder 401 o 403; 404 significa que no quedó activo. */
async function checkFlows(paths) {
  for (const path of paths) {
    let status = 404
    for (let attempt = 0; attempt < 30 && status === 404; attempt++) {
      status = (await globalThis.fetch(`${BASE}/webhook/${path}`, { method: 'POST' })).status
      if (status === 404) await sleep(1000)
    }
    if (status !== 401 && status !== 403) throw new Error(`El flujo ${path} no quedó protegido y activo (${status}).`)
  }
}

main().catch((error) => {
  console.error(String(error.stderr || error.message || error).trim())
  process.exitCode = 1
})
