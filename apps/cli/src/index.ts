import { createSqliteStore, dataDir, readEnv } from '@kairo/agent'
import { createClock, createSupabaseQueue, DEVICES, type OrderQueue } from '@kairo/core'
import { createClient } from '@supabase/supabase-js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createApp, type Reply } from './app.js'
import { createCloud } from './cloud.js'
import { queueClient } from './queue-client.js'

const TIMEOUT_MS = 15_000

const argsSchema = z.object({
  equipo: z.enum(DEVICES, `--equipo debe ser ${DEVICES.join(', ')}.`).default(process.platform === 'darwin' ? 'mac' : 'pc'),
  datos: z.string().min(1).optional(),
})

const fetchWithTimeout: typeof fetch = (input, init) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout })
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function main() {
  const { values } = parseArgs({ options: { equipo: { type: 'string' }, datos: { type: 'string' } } })
  const args = argsSchema.safeParse(values)
  if (!args.success) throw new Error(args.error.issues.map((issue) => issue.message).join(' '))
  const { equipo: device, datos } = args.data
  // `npm run` deja la carpeta actual en la raíz del repositorio. Lo ya definido en el entorno manda.
  if (existsSync('.env')) process.loadEnvFile()
  const env = readEnv(process.env)

  // `npm run` cambia de carpeta: las rutas relativas son respecto a donde se escribió la orden.
  const folder = datos ? resolve(process.env.INIT_CWD ?? '', datos) : dataDir(process.platform, process.env, homedir())
  mkdirSync(folder, { recursive: true })
  const store = createSqliteStore(join(folder, 'kairo.sqlite'))
  const clock = createClock(device, Date.now, (await store.lastStamp()) ?? undefined)

  let cloud: ReturnType<typeof createCloud> | null = null
  let queue: OrderQueue | null = null
  if (env.supabase) {
    // La sesión vive solo en memoria: al salir hay que volver a entrar.
    const client = createClient(env.supabase.url, env.supabase.key, {
      auth: { persistSession: false },
      global: { fetch: fetchWithTimeout },
    })
    cloud = createCloud({ client, url: env.supabase.url, store, clock, outbox: store.outbox })
    queue = createSupabaseQueue(queueClient(client))
  }
  const app = createApp({
    store, clock, cloud, queue, outbox: store.outbox, sha256, device, now: () => new Date(), newId: randomUUID,
  })

  const terminal = process.stdin.isTTY === true
  let hidden = false
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!hidden) process.stdout.write(chunk, encoding)
      done()
    },
  })
  // Sin historial, para que la contraseña no vuelva con la flecha arriba.
  const input = createInterface({ input: process.stdin, output, terminal, historySize: 0 })
  let closed = false
  input.on('close', () => (closed = true))
  const lines = input[Symbol.asyncIterator]()
  const say = (text: string) => text && process.stdout.write(`${text}\n`)
  const prompt = () => {
    if (terminal && !closed) input.prompt()
  }

  say(`Kairo (equipo ${device})${cloud ? '' : ', solo en este equipo'}. Escribe /ayuda.`)
  prompt()
  for (let next = await lines.next(); !next.done; next = await lines.next()) {
    if (hidden) process.stdout.write('\n')
    hidden = false
    // Un fallo del disco no debe cerrar la sesión de trabajo.
    const reply: Reply = await app.handle(next.value).catch((error: unknown) => ({ text: `Algo falló: ${describe(error)}` }))
    say(reply.text)
    if (reply.exit) break
    if (reply.hidden) hidden = terminal
    else prompt()
  }

  input.close()
  await app.close()
  await cloud?.signOut()
  store.close()
}

main().catch((error: unknown) => {
  process.stderr.write(`${describe(error)}\n`)
  process.exitCode = 1
})
