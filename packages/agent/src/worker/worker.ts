import {
  canonical,
  payloadHash,
  QueueError,
  type Approval,
  type Capability,
  type Claim,
  type Device,
  type Order,
  type OrderQueue,
} from '@kairo/core'
import { z } from 'zod'
import type { History } from '../store/history.js'

/** Hora y temporizadores. `after` devuelve cómo cancelarlo. */
export type Scheduler = {
  now(): number
  after(ms: number, run: () => void): () => void
}

const outcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('terminada'), status: z.enum(['hecha', 'fallida']), result: z.string().nullable() }),
  z.object({ kind: z.literal('espera_aprobacion') }),
  z.object({ kind: z.literal('reintentar'), delaySeconds: z.number() }),
])

export type Outcome = z.infer<typeof outcomeSchema>

export type Job = {
  order: Order
  /** Las de esta orden, en cualquier estado y en orden de creación. */
  approvals: Approval[]
  /** Se aborta al parar, al perder la reserva o al pasar el tiempo máximo. */
  signal: AbortSignal
  /**
   * Pide permiso y suelta la orden: después hay que devolver `espera_aprobacion`. Devuelve el id.
   * Mientras se pide no entra ningún efecto, y tras un efecto o una llamada dudosos ya no se puede pedir.
   * No se llama desde dentro de un efecto: espera a que terminen los efectos en curso.
   */
  requestApproval(request: { action: string; preview: unknown }): Promise<string>
  /**
   * El único camino a un efecto. `action` y `preview` son lo que de verdad se va a ejecutar; `effect`
   * recibe una copia congelada de lo firmado y debe usar solo esa. Si lanza, no se reintenta.
   * Los efectos van de uno en uno: no se llama desde dentro de otro efecto.
   */
  withApproval<T>(
    approval: Pick<Approval, 'id' | 'orderId'>,
    action: string,
    preview: unknown,
    effect: (preview: unknown, signal: AbortSignal) => Promise<T>,
  ): Promise<T>
}

export type WorkerDeps = {
  queue: Pick<OrderQueue, 'claim' | 'renew' | 'requestApproval' | 'useApproval' | 'finish' | 'release' | 'approvalsFor'>
  device: Device
  capabilities: Capability[]
  /** Hace el trabajo. Debe dejarlo en cuanto `job.signal` se aborte. */
  execute: (job: Job) => Promise<Outcome>
  sha256: (text: string) => string
  history: Pick<History, 'add'>
  scheduler?: Scheduler
  /** Cuánto puede tardar el ejecutor con una orden antes de abortarlo. */
  maxDurationMs?: number
}

const SECOND = 1000
const POLL = 5 * SECOND
const POLL_MAX = 60 * SECOND
const RENEW = 40 * SECOND
/** La base da 2 minutos; el margen cubre el viaje de la petición. */
const LEASE = 110 * SECOND
const RETRIES = [1 * SECOND, 5 * SECOND, 15 * SECOND]
/** Lo que se espera a un trabajo después de abortarlo. */
const STOP_LIMIT = 10 * SECOND
const MAX_DURATION = 60 * 60 * SECOND
/** Espera al devolver una orden cuando no se sabe qué llegó a la base. */
const DOUBT_SECONDS = 60
const MAX_DELAY_SECONDS = 86_400
const MAX_RESULT = 20_000
const FAILED = 'No se pudo completar la orden.'
const TIMED_OUT = 'La orden superó el tiempo máximo y se detuvo.'

const systemScheduler: Scheduler = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
}

/** Todo lo que se sabe de la orden en curso. */
type Run = {
  order: Order
  claimToken: string
  controller: AbortController
  /** Hasta cuándo es seguro que la reserva sigue siendo nuestra. */
  deadline: number
  cancelRenew: () => void
  cancelWatch: () => void
  /** La base ya no la reconoce como nuestra: no se hace nada más. */
  lost: boolean
  stopped: boolean
  timedOut: boolean
  /** Ya se decidió qué pasa con la orden: lo que responda tarde no se anota ni se reintenta. */
  done: boolean
  /** El ejecutor ya respondió o se abandonó: no admite llamadas nuevas. */
  closed: boolean
  closing: boolean
  asking: boolean
  /** Hay una petición en marcha o sin resolver: no entra ningún efecto ni otra petición. */
  handingOff: boolean
  /** La aprobación quedó pedida y la orden ya no es nuestra. */
  handedOff: boolean
  /** Falló una llamada y no se sabe si la base la aplicó. */
  doubt: boolean
  /** Un efecto lanzó: pudo ocurrir o no. */
  uncertain: boolean
  /** Hubo efectos, ahora o en una ejecución anterior. */
  effected: boolean
  /** La fila de efectos: cada uno empieza cuando acaba el anterior. */
  effects: Promise<unknown>
  pendingEffects: number
  requests: Promise<unknown>[]
  released?: Promise<void>
}

const ignore = () => {}

/** La base dijo que no: no aplicó nada y repetir no cambia la respuesta. */
const definite = (error: unknown) =>
  error instanceof QueueError && (error.rejection !== null || error.reason === 'invalido')

const lostBy = (error: unknown) =>
  error instanceof QueueError && (error.rejection === 'reserva' || error.rejection === 'no_existe')

/** La copia que se firma, que es la misma que se envía o se ejecuta. */
const copyJson = (value: unknown): unknown => JSON.parse(canonical(value))

function deepFreeze(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  Object.values(value).forEach(deepFreeze)
  return Object.freeze(value)
}

/** Por caracteres, como cuenta Postgres, y sin lo que no puede guardar. */
function clip(text: string | null): string | null {
  if (text === null) return null
  return Array.from(text)
    .filter((char) => char !== '\u0000' && !/\p{Surrogate}/u.test(char))
    .slice(0, MAX_RESULT)
    .join('')
}

const uuidFrom = (hex: string) =>
  `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`

/** Reclama órdenes y las ejecuta de una en una. */
export function createWorker(deps: WorkerDeps): {
  start(): void
  stop(): Promise<void>
  /** Con una orden en ejecución. */
  busy(): boolean
} {
  const { queue, device, capabilities, execute, sha256, history, scheduler = systemScheduler } = deps
  const { maxDurationMs = MAX_DURATION } = deps
  let current: Run | null = null
  let active: Promise<void> = Promise.resolve()
  let cancelPoll = ignore
  let failures = 0
  let started = false
  let stopping: Promise<void> | null = null

  function note(run: Run, action: string, target: string, outcome: string) {
    if (run.done) return
    try {
      history.add({ at: new Date(scheduler.now()).toISOString(), orderId: run.order.id, action, target, outcome })
    } catch {
      // Anotar nunca cambia lo que se ejecuta.
    }
  }

  const sleep = (ms: number) => new Promise<void>((resolve) => void scheduler.after(ms, resolve))

  /** `work`, pero sin esperar más de `ms`. */
  function within(ms: number, work: Promise<unknown>): Promise<void> {
    return new Promise((resolve) => {
      const cancel = scheduler.after(ms, resolve)
      const done = () => {
        cancel()
        resolve()
      }
      work.then(done, done)
    })
  }

  /** Para llamadas que se pueden repetir sin cambiar el resultado. */
  async function retry<T>(run: Run, call: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await call()
      } catch (error) {
        const wait = RETRIES[attempt]
        if (wait === undefined || definite(error) || run.lost || run.done) throw error
        await sleep(wait)
        if (run.lost || run.done) throw error
      }
    }
  }

  function dispose(run: Run) {
    run.cancelRenew()
    run.cancelWatch()
  }

  function lose(run: Run) {
    if (run.lost || run.handedOff) return
    run.lost = true
    dispose(run)
    run.controller.abort()
    note(run, 'reserva-perdida', run.order.type, 'sin más cambios')
  }

  const expired = (run: Run) => scheduler.now() >= run.deadline

  /** Desde `sentAt`, el momento en que se pidió la reserva o su renovación. */
  function extend(run: Run, sentAt: number) {
    if (run.done || run.lost) return
    run.deadline = Math.max(run.deadline, sentAt + LEASE)
    run.cancelWatch()
    run.cancelWatch = scheduler.after(run.deadline - scheduler.now(), () => lose(run))
  }

  async function renew(run: Run) {
    if (expired(run)) return lose(run)
    const sentAt = scheduler.now()
    try {
      await queue.renew(run.order.id, run.claimToken)
      if (!run.lost && !run.handedOff) extend(run, sentAt)
    } catch (error) {
      // Mientras se pide o se cierra, soltar la reserva es lo esperado: lo dirá esa llamada.
      if (lostBy(error) && !run.asking && !run.closing) lose(run)
    }
  }

  function keepAlive(run: Run) {
    run.cancelRenew = scheduler.after(RENEW, () => {
      keepAlive(run)
      void renew(run)
    })
  }

  /** La reserva sigue siendo nuestra y nada abortó el trabajo. */
  function ensureHeld(run: Run) {
    if (expired(run)) lose(run)
    if (run.lost || run.stopped || run.timedOut || run.handedOff) throw new Error('La orden ya no se puede ejecutar aquí.')
  }

  function ensureOpen(run: Run) {
    ensureHeld(run)
    if (run.closed) throw new Error('El trabajo de esta orden ya terminó.')
  }

  function ensureNoDoubt(run: Run) {
    if (run.doubt || run.uncertain) throw new Error('Tras un fallo no se hace nada más con esta orden.')
  }

  /** Para admitir una llamada nueva del ejecutor. */
  function ensureClean(run: Run) {
    ensureOpen(run)
    ensureNoDoubt(run)
    if (run.handingOff) throw new Error('Hay una petición de permiso en marcha.')
  }

  async function requestApproval(run: Run, request: { action: string; preview: unknown }): Promise<string> {
    ensureClean(run)
    const { action } = request
    const preview = copyJson(request.preview)
    const hash = payloadHash(action, preview, sha256)
    // Igual entre reintentos; otra reserva es otra petición.
    const id = uuidFrom(sha256(canonical([run.order.id, run.claimToken, hash])))
    // Se cierra la puerta antes del primer `await`.
    run.handingOff = true
    await run.effects
    // Sin mirar `closed`: el ejecutor pudo responder sin esperar esta petición.
    ensureHeld(run)
    ensureNoDoubt(run)
    run.asking = true
    try {
      await retry(run, () =>
        queue.requestApproval({
          id,
          orderId: run.order.id,
          claimToken: run.claimToken,
          action,
          preview,
          payloadHash: hash,
        }),
      )
    } catch (error) {
      if (lostBy(error)) lose(run)
      else if (definite(error)) run.handingOff = false
      else run.doubt = true
      throw error
    } finally {
      run.asking = false
    }
    run.handedOff = true
    dispose(run)
    note(run, 'aprobacion-pedida', id, 'en espera')
    return id
  }

  async function useAndRun<T>(
    run: Run,
    known: ReadonlyMap<string, Approval['status']>,
    approval: Pick<Approval, 'id' | 'orderId'>,
    action: string,
    preview: unknown,
    effect: (preview: unknown, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    ensureClean(run)
    const { id, orderId } = approval
    if (orderId !== run.order.id) throw new Error('Esa aprobación es de otra orden.')
    if (known.get(id) !== 'aprobada') throw new Error('Esa aprobación no está aprobada para esta orden.')
    // Se copia y se firma ya: mientras espera su turno nadie puede cambiarlo.
    const content = deepFreeze(copyJson(preview))
    const hash = payloadHash(action, content, sha256)

    const turn = run.effects.then(async () => {
      ensureHeld(run)
      ensureNoDoubt(run)
      const sentAt = scheduler.now()
      try {
        await queue.useApproval(id, run.claimToken, hash)
      } catch (error) {
        // Sin respuesta puede haber quedado usada: no se ejecuta, y al devolver la orden decide la base.
        // `no_existe` habla de la aprobación, no de la reserva.
        if (error instanceof QueueError && error.rejection === 'reserva') lose(run)
        else if (!definite(error)) run.doubt = true
        throw error
      }
      run.effected = true
      extend(run, sentAt)
      ensureHeld(run)
      note(run, 'efecto-usado', id, 'autorizado')
      try {
        return await effect(content, run.controller.signal)
      } catch (error) {
        run.uncertain = true
        note(run, 'efecto-incierto', id, 'por revisar')
        throw error
      }
    })
    run.pendingEffects += 1
    const settled = () => void (run.pendingEffects -= 1)
    run.effects = turn.then(settled, settled)
    return turn
  }

  /** Una sola devolución por reserva, aunque la pidan `stop` y la ejecución. */
  function release(run: Run, delaySeconds: number): Promise<void> {
    run.released ??= retry(run, () => queue.release(run.order.id, run.claimToken, delaySeconds)).then(
      (status) => note(run, 'orden-devuelta', run.order.type, status),
      () => note(run, 'orden-devuelta', run.order.type, 'sin confirmar'),
    )
    return run.released
  }

  /** Si no llega a confirmarse, la reserva vence y la base decide según haya efectos. */
  async function finish(run: Run, status: 'hecha' | 'fallida', result: string | null) {
    run.closing = true
    const text = clip(result)
    try {
      await retry(run, () => queue.finish(run.order.id, run.claimToken, status, text))
      note(run, 'orden-terminada', run.order.type, status)
    } catch {
      note(run, 'orden-terminada', run.order.type, 'sin confirmar')
    }
  }

  /** Ejecuta y espera todo lo que el ejecutor dejó en marcha. */
  async function attempt(run: Run, approvals: Approval[]): Promise<Outcome | null> {
    // Copia propia: lo que el ejecutor haga con su lista no cambia qué aprobaciones valen.
    const known = new Map(approvals.map((each) => [each.id, each.status]))
    let outcome: Outcome | null = null
    try {
      const job: Job = {
        order: structuredClone(run.order),
        approvals: structuredClone(approvals),
        signal: run.controller.signal,
        requestApproval: (request) => {
          const asked = requestApproval(run, request)
          run.requests.push(asked.catch(ignore))
          return asked
        },
        withApproval: (approval, action, preview, effect) => {
          const used = useAndRun(run, known, approval, action, preview, effect)
          used.catch(ignore)
          return used
        },
      }
      outcome = outcomeSchema.parse(await execute(job))
    } catch {
      // El error crudo puede llevar contenido o secretos: no se guarda.
    }
    run.closed = true
    await Promise.all([run.effects, ...run.requests])
    return outcome
  }

  /** Como `attempt`, pero tras un aborto no se le espera más que `STOP_LIMIT`. */
  async function bounded(run: Run, approvals: Approval[]): Promise<Outcome | null> {
    let cancelGrace = ignore
    const abandoned = new Promise<null>((resolve) => {
      const grace = () => {
        cancelGrace = scheduler.after(STOP_LIMIT, () => resolve(null))
      }
      run.controller.signal.addEventListener('abort', grace, { once: true })
    })
    const cancelMax = scheduler.after(maxDurationMs, () => {
      if (run.controller.signal.aborted) return
      run.timedOut = true
      note(run, 'tiempo-agotado', run.order.type, 'abortada')
      run.controller.abort()
    })
    try {
      return await Promise.race([attempt(run, approvals), abandoned])
    } finally {
      cancelMax()
      cancelGrace()
      run.closed = true
    }
  }

  async function work(run: Run) {
    let approvals: Approval[]
    try {
      approvals = await queue.approvalsFor(run.order.id)
    } catch {
      return release(run, run.stopped ? 0 : DOUBT_SECONDS)
    }
    if (run.lost) return
    if (run.stopped) return release(run, 0)

    const outcome = await bounded(run, approvals)
    // Lo que siga pendiente se abandonó: pudo ocurrir o no.
    if (run.pendingEffects > 0) run.uncertain = true
    if (run.handingOff && run.asking) run.doubt = true

    if (run.lost || run.handedOff) return
    if (run.stopped) return release(run, 0)
    if (run.doubt) return release(run, DOUBT_SECONDS)
    // Con efectos, devolverla la deja `por_revisar`.
    if (run.uncertain) return release(run, 0)
    if (run.timedOut) return run.effected ? release(run, 0) : finish(run, 'fallida', TIMED_OUT)
    if (outcome?.kind === 'terminada') return finish(run, outcome.status, outcome.result)
    if (outcome?.kind === 'reintentar') {
      const delay = Math.ceil(outcome.delaySeconds) || 0
      return release(run, Math.min(Math.max(delay, 0), MAX_DELAY_SECONDS))
    }
    if (run.effected) return release(run, 0)
    return finish(run, 'fallida', FAILED)
  }

  async function process({ order, claimToken }: Claim, sentAt: number) {
    const run: Run = {
      order,
      claimToken,
      controller: new AbortController(),
      deadline: 0,
      cancelRenew: ignore,
      cancelWatch: ignore,
      lost: false,
      stopped: stopping !== null,
      timedOut: false,
      done: false,
      closed: false,
      closing: false,
      asking: false,
      handingOff: false,
      handedOff: false,
      doubt: false,
      uncertain: false,
      effected: order.effectStarted,
      effects: Promise.resolve(),
      pendingEffects: 0,
      requests: [],
    }
    current = run
    extend(run, sentAt)
    keepAlive(run)
    note(run, 'orden-reclamada', order.type, 'en curso')
    try {
      await work(run)
    } finally {
      run.done = true
      dispose(run)
      current = null
    }
  }

  async function tick() {
    let wait = POLL
    try {
      const sentAt = scheduler.now()
      const claim = await queue.claim(device, capabilities)
      failures = 0
      if (claim) await process(claim, sentAt)
    } catch {
      // Sin red o sin sesión: se sigue intentando, cada vez más despacio.
      wait = Math.min(POLL * 2 ** failures, POLL_MAX)
      failures += 1
    }
    if (!stopping) {
      cancelPoll = scheduler.after(wait, () => {
        active = tick()
      })
    }
  }

  async function halt() {
    cancelPoll()
    const run = current
    if (run) {
      run.stopped = true
      run.controller.abort()
    }
    await within(STOP_LIMIT, active)
    // El ejecutor no respondió a tiempo: se devuelve igual, y ya no puede usar aprobaciones.
    if (run && current === run && !run.lost && !run.handedOff) {
      await within(STOP_LIMIT, release(run, 0))
      dispose(run)
    }
  }

  return {
    start() {
      if (started || stopping) return
      started = true
      active = tick()
    },
    stop() {
      stopping ??= halt()
      return stopping
    },
    busy: () => current !== null,
  }
}
