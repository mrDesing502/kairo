import {
  createMacNotifier,
  createN8nClient,
  createOpenboardBridge,
  createOpenboardClient,
  createProjectWork,
  createSessionKey,
  createSqliteStore,
  createWindowsNotifier,
  createWorker,
  dataDir,
  findOpenboard,
  readEnv,
  runClaude,
  type SessionKey,
} from '@kairo/agent'
import { createClock, createSupabaseQueue, DEVICES, type OrderQueue } from '@kairo/core'
import { createClient } from '@supabase/supabase-js'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { clearLine, createInterface, cursorTo } from 'node:readline'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { z } from 'zod'
import { createApp, type Reply } from './app.js'
import { createBoardControl, type BoardControl } from './board.js'
import { createCloud } from './cloud.js'
import { queueClient } from './queue-client.js'
import { createSimulatedClock, isLocalUrl, parseSimulatedStart } from './time.js'
import { createWorkControl, type WorkControl } from './work.js'

const TIMEOUT_MS = 15_000
const TICK_MS = 30_000

const argsSchema = z.object({
  equipo: z.enum(DEVICES, `--equipo debe ser ${DEVICES.join(', ')}.`).default(process.platform === 'darwin' ? 'mac' : 'pc'),
  datos: z.string().min(1).optional(),
  ahora: z.string().optional(),
  'sin-trabajo': z.boolean().default(false),
})

const fetchWithTimeout: typeof fetch = (input, init) => {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout })
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error))

async function main() {
  const { values } = parseArgs({
    options: {
      equipo: { type: 'string' },
      datos: { type: 'string' },
      ahora: { type: 'string' },
      'sin-trabajo': { type: 'boolean' },
    },
  })
  const args = argsSchema.safeParse(values)
  if (!args.success) throw new Error(args.error.issues.map((issue) => issue.message).join(' '))
  const { equipo: device, datos, ahora, 'sin-trabajo': withoutWork } = args.data
  // La hora simulada no debe tocar la lista ni la nube de verdad.
  if (ahora !== undefined && !datos) throw new Error('--ahora necesita --datos <carpeta> para no tocar los datos reales.')
  const simulation = ahora === undefined ? undefined : createSimulatedClock(parseSimulatedStart(ahora))
  // `npm run` deja la carpeta actual en la raíz del repositorio. Lo ya definido en el entorno manda.
  if (existsSync('.env')) process.loadEnvFile()
  const env = readEnv(process.env)

  // `npm run` cambia de carpeta: las rutas relativas son respecto a donde se escribió la orden.
  const folder = datos ? resolve(process.env.INIT_CWD ?? '', datos) : dataDir(process.platform, process.env, homedir())
  mkdirSync(folder, { recursive: true })
  const store = createSqliteStore(join(folder, 'kairo.sqlite'))
  const clock = createClock(device, Date.now, (await store.lastStamp()) ?? undefined)
  clock.seeServerTime(await store.serverTime())

  let cloud: ReturnType<typeof createCloud> | null = null
  let queue: OrderQueue | null = null
  const remoteBlocked = simulation !== undefined && env.supabase !== null && !isLocalUrl(env.supabase.url)
  if (env.supabase && !remoteBlocked) {
    // La sesión vive solo en memoria: al salir hay que volver a entrar.
    const client = createClient(env.supabase.url, env.supabase.key, {
      auth: { persistSession: false },
      global: { fetch: fetchWithTimeout },
    })
    cloud = createCloud({ client, url: env.supabase.url, store, clock, outbox: store.outbox })
    queue = createSupabaseQueue(queueClient(client))
  }
  // Con la hora simulada no se leen los correos ni se llama a Claude de verdad.
  const google = env.n8n && !simulation ? { n8n: createN8nClient(env.n8n), run: runClaude } : null
  // Con la hora simulada no se sale a la red; el teléfono no llama a Claude.
  const morning = simulation ? null : { fetch, run: device === 'telefono' ? null : runClaude }
  // La memoria de Boost IA es de la computadora: ni con la hora simulada ni en el teléfono.
  const memory = simulation || device === 'telefono' ? null : { fetch, run: runClaude }
  // El ejecutor: solo en una computadora con cola, y nunca con la hora simulada.
  let work: WorkControl | undefined
  // Una por proceso: la que se muestra es la que comprueba el ejecutor. Solo en memoria.
  let sessionKey: SessionKey | undefined
  if (queue && !withoutWork && !simulation && device !== 'telefono') {
    const orders = queue
    sessionKey = createSessionKey()
    const project = createProjectWork({
      local: store.local, dataFolder: folder, history: store.history, sha256, run: runClaude, sessionKey,
    })
    work = createWorkControl({
      sweep: project.sweep,
      build: (note) =>
        createWorker({
          queue: orders,
          device,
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
  }
  // El tablero: solo en la Mac y con los datos de verdad; otra lista no debe mezclarse con él.
  let board: BoardControl | undefined
  if (device === 'mac' && !simulation && !datos) {
    const program = findOpenboard({ platform: process.platform, home: homedir(), configured: env.openboard })
    const bridge = program
      ? createOpenboardBridge({
          api: createOpenboardClient({ program }), store, clock, device, now: () => new Date(), newId: randomUUID,
        })
      : null
    board = createBoardControl(bridge && bridge.pass)
  }
  // Con la hora simulada los avisos son de mentira: solo salen en la terminal.
  const systemNotifier = () => {
    if (device === 'mac' && process.platform === 'darwin') return createMacNotifier()
    if (device === 'pc' && process.platform === 'win32') return createWindowsNotifier()
    return undefined
  }
  const notifier = simulation ? undefined : systemNotifier()
  // Lo que se muestra mientras una orden sigue en curso; sin volver a poner el indicador.
  let announce = (text: string) => void process.stdout.write(`${text}\n`)
  const app = createApp({
    store, local: store.local, clock, cloud, queue, google, morning, memory, outbox: store.outbox, sha256, device, newId: randomUUID,
    now: simulation?.now ?? (() => new Date()), baseDir: process.env.INIT_CWD, simulation,
    history: store.history, dataFolder: folder, work, sessionKey, board, notifier,
    planner: simulation || device === 'telefono' ? null : runClaude,
    announce: (text) => announce(text),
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

  /** Muestra algo sin estropear lo que se está escribiendo. */
  const interrupt = (text: string) => {
    if (!text) return
    if (!terminal || closed) return void say(text)
    clearLine(process.stdout, 0)
    cursorTo(process.stdout, 0)
    say(text)
    input.prompt(true)
  }
  announce = (text) => {
    if (terminal) {
      clearLine(process.stdout, 0)
      cursorTo(process.stdout, 0)
    }
    say(text)
  }
  const beat = (show: (text: string) => void) =>
    app.tick().then(show, (error: unknown) => show(`Algo falló: ${describe(error)}`))

  say(`Kairo (equipo ${device})${cloud ? '' : ', solo en este equipo'}. Escribe /ayuda.`)
  if (simulation) say(`Modo de prueba: hora simulada ${ahora}. /ahora HH:mm la adelanta.`)
  if (remoteBlocked) say('Con --ahora no me conecto a una nube que no sea local.')
  await beat(say)
  const timer = setInterval(() => void beat(interrupt), TICK_MS)
  timer.unref()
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

  clearInterval(timer)
  input.close()
  await app.close()
  await cloud?.signOut()
  store.close()
}

main().catch((error: unknown) => {
  process.stderr.write(`${describe(error)}\n`)
  process.exitCode = 1
})
