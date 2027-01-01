import {
  createOrder,
  payloadHash,
  QueueError,
  type Approval,
  type Order,
} from '@kairo/core'
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { HistoryEntry } from '../store/history.js'
import { createWorker, type Job, type Outcome, type Scheduler, type WorkerDeps } from './worker.js'

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const uuid = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const START = Date.parse('2026-12-28T15:00:00.000Z')
const MINUTE = 60_000

/** Deja correr las promesas pendientes. */
const flush = async () => {
  for (let i = 0; i < 100; i += 1) await Promise.resolve()
}

/** Reloj falso: el tiempo solo pasa con `advance`. */
function fakeClock() {
  let time = START
  let seq = 0
  const timers = new Map<number, { at: number; run: () => void }>()
  const scheduler: Scheduler = {
    now: () => time,
    after(ms, run) {
      const id = (seq += 1)
      timers.set(id, { at: time + ms, run })
      return () => void timers.delete(id)
    },
  }
  return {
    scheduler,
    async advance(ms: number) {
      const end = time + ms
      await flush()
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        time = Math.max(time, due[1].at)
        due[1].run()
        await flush()
      }
      time = end
    },
    /** Como una computadora dormida: la hora avanza y los temporizadores no corren. */
    sleep(ms: number) {
      time += ms
    },
  }
}

const PREVIEW = { para: 'ana@example.com', asunto: 'Secreto', cuerpo: 'Hola' }

const approved = (orderId: string, preview: unknown = PREVIEW, n = 1): Approval => ({
  id: uuid(900 + n), orderId, action: 'correo-enviar', preview,
  payloadHash: payloadHash('correo-enviar', preview, sha256), status: 'aprobada',
})

type Fault = 'antes' | 'despues' | 'rechazo' | 'colgado'

/** La base en memoria, con las mismas reglas de reserva que las funciones SQL. */
function fakeQueue(now: () => number) {
  type Row = { order: Order; token: string | null; lease: number; notBefore: number; closedToken: string | null }
  const rows = new Map<string, Row>()
  const approvals = new Map<string, Approval>()
  const calls: { op: string; args: unknown[]; at: number }[] = []
  /** Fallos a inyectar, por operación y en orden. */
  const faults: Record<string, Fault[]> = {}
  let tokens = 0

  const rejected = (rejection: 'reserva' | 'aprobacion') => new QueueError('otro', rejection, rejection)
  const offline = () => new QueueError('sin_conexion', 'sin red')

  async function run<T>(op: string, args: unknown[], work: () => T): Promise<T> {
    calls.push({ op, args, at: now() })
    const fault = faults[op]?.shift()
    if (fault === 'colgado') return new Promise<T>(() => {})
    if (fault === 'antes') throw offline()
    if (fault === 'rechazo') throw rejected('reserva')
    const result = work()
    if (fault === 'despues') throw offline()
    return result
  }

  function held(id: string, token: string): Row {
    const row = rows.get(id)
    if (!row || row.order.status !== 'en_curso' || row.token !== token || row.lease <= now()) throw rejected('reserva')
    return row
  }

  function close(row: Row, patch: Partial<Order>) {
    row.order = { ...row.order, ...patch }
    row.token = null
  }

  const queue: WorkerDeps['queue'] = {
    claim: (device, capabilities) =>
      run('claim', [device, capabilities], () => {
        for (const row of rows.values()) {
          if (row.order.status === 'en_curso' && row.lease <= now()) {
            close(row, { status: row.order.effectStarted ? 'por_revisar' : 'en_cola' })
          }
        }
        const row = [...rows.values()].find(
          (each) =>
            each.order.status === 'en_cola' &&
            (each.order.device === null || each.order.device === device) &&
            each.notBefore <= now(),
        )
        if (!row) return null
        const claimToken = uuid(500 + (tokens += 1))
        row.order = { ...row.order, status: 'en_curso', claimedBy: device }
        row.token = claimToken
        row.lease = now() + 2 * MINUTE
        return { order: { ...row.order }, claimToken }
      }),
    renew: (id, token) =>
      run('renew', [id], () => {
        held(id, token).lease = now() + 2 * MINUTE
      }),
    requestApproval: (input) =>
      run('requestApproval', [input], () => {
        if (approvals.has(input.id)) return
        const row = held(input.orderId, input.claimToken)
        approvals.set(input.id, {
          id: input.id, orderId: input.orderId, action: input.action, preview: input.preview,
          payloadHash: input.payloadHash, status: 'pendiente',
        })
        close(row, { status: 'espera_aprobacion', claimedBy: null, device: row.order.claimedBy as 'pc' })
      }),
    useApproval: (id, token, hash) =>
      run('useApproval', [id, hash], () => {
        const approval = approvals.get(id)
        if (!approval) throw new QueueError('otro', 'no existe', 'no_existe')
        const row = held(approval.orderId, token)
        if (approval.status !== 'aprobada' || approval.payloadHash !== hash) throw rejected('aprobacion')
        approvals.set(id, { ...approval, status: 'usada' })
        row.order = { ...row.order, effectStarted: true }
        row.lease = now() + 2 * MINUTE
      }),
    finish: (id, token, status, result) =>
      run('finish', [id, status, result], () => {
        const row = rows.get(id)
        if (row && row.closedToken === token && row.order.status === status && row.order.result === result) return
        const mine = held(id, token)
        mine.closedToken = token
        close(mine, { status, result })
      }),
    release: (id, token, delaySeconds) =>
      run('release', [id, delaySeconds], () => {
        const row = held(id, token)
        const status = row.order.effectStarted ? 'por_revisar' : 'en_cola'
        row.notBefore = now() + delaySeconds * 1000
        close(row, { status, claimedBy: null })
        return status
      }),
    approvalsFor: (orderId) =>
      run('approvalsFor', [orderId], () => [...approvals.values()].filter((each) => each.orderId === orderId)),
  }

  return {
    queue,
    faults,
    calls,
    approvals,
    ops: (op: string) => calls.filter((call) => call.op === op),
    add(n: number, patch: Partial<Order> = {}) {
      const base = createOrder(
        { type: 'correo', request: `pedido secreto ${n}` },
        { id: uuid(n), createdAt: new Date(START).toISOString() },
      )
      const order: Order = {
        ...base, status: 'en_cola', claimedBy: null, effectStarted: false, result: null, notBefore: null, ...patch,
      }
      rows.set(order.id, { order, token: null, lease: 0, notBefore: 0, closedToken: null })
      return order.id
    },
    order: (n = 1) => rows.get(uuid(n))?.order,
    cancel(n = 1) {
      const row = rows.get(uuid(n))
      if (row) close(row, { status: 'cancelada' })
    },
  }
}

type Execute = (job: Job) => Promise<Outcome>

function setup(execute: Execute, extra: Partial<WorkerDeps> = {}) {
  const clock = fakeClock()
  const db = fakeQueue(clock.scheduler.now)
  const entries: HistoryEntry[] = []
  const worker = createWorker({
    queue: db.queue,
    device: 'pc',
    capabilities: ['claude', 'n8n'],
    execute,
    sha256,
    history: { add: (entry) => void entries.push(entry) },
    scheduler: clock.scheduler,
    ...extra,
  })
  return { worker, db, clock, entries }
}

const done: Outcome = { kind: 'terminada', status: 'hecha', result: 'listo' }

/** Una promesa que se resuelve desde fuera. */
function gate<T = void>() {
  let open: (value: T) => void = () => {}
  const promise = new Promise<T>((resolve) => (open = resolve))
  return { promise, open }
}

/** Ejecutor que usa la primera aprobación y anota lo que de verdad se ejecutó. */
function sender(sent: unknown[], change: (preview: typeof PREVIEW) => unknown = (preview) => preview): Execute {
  return async (job) => {
    const [approval] = job.approvals
    if (!approval) return done
    await job.withApproval(approval, approval.action, change(approval.preview as typeof PREVIEW), async (content) => {
      sent.push(content)
    })
    return done
  }
}

function withApproved(execute: Execute, extra?: Partial<WorkerDeps>) {
  const context = setup(execute, extra)
  const id = context.db.add(1)
  context.db.approvals.set(uuid(901), approved(id))
  return context
}

describe('ejecutor · lo básico', () => {
  it('reclama, ejecuta y termina, y anota cada paso sin contenido', async () => {
    const jobs: Job[] = []
    const { worker, db, clock, entries } = setup(async (job) => {
      jobs.push(job)
      return done
    })
    db.add(1)
    worker.start()
    worker.start()
    await clock.advance(0)
    expect(db.order()).toMatchObject({ status: 'hecha', result: 'listo' })
    expect(db.ops('claim')[0]?.args).toEqual(['pc', ['claude', 'n8n']])
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ order: { id: uuid(1) }, approvals: [] })
    expect(entries.map((each) => each.action)).toEqual(['orden-reclamada', 'orden-terminada'])
    expect(JSON.stringify(entries)).not.toContain('secreto')
    await worker.stop()
  })

  it('con la red caída o sin sesión sigue intentando, cada vez más despacio', async () => {
    const { worker, db, clock } = setup(async () => done)
    db.faults.claim = Array<Fault>(30).fill('antes')
    worker.start()
    await clock.advance(10 * MINUTE)
    const tries = db.ops('claim').length
    expect(tries).toBeGreaterThan(5)
    expect(tries).toBeLessThan(20)
    db.faults.claim = []
    db.add(1)
    await clock.advance(MINUTE)
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })

  it('nunca ejecuta dos órdenes a la vez', async () => {
    let running = 0
    let most = 0
    const gates = [gate(), gate()]
    let next = 0
    const { worker, db, clock } = setup(async () => {
      running += 1
      most = Math.max(most, running)
      await gates[next++]?.promise
      running -= 1
      return done
    })
    db.add(1)
    db.add(2)
    worker.start()
    await clock.advance(5 * MINUTE)
    expect(db.ops('claim')).toHaveLength(1)
    gates[0]?.open()
    gates[1]?.open()
    await clock.advance(MINUTE)
    expect(most).toBe(1)
    expect([db.order(1)?.status, db.order(2)?.status]).toEqual(['hecha', 'hecha'])
    await worker.stop()
  })

  it('el resultado se recorta a 20000 caracteres sin partir pares ni mandar lo que Postgres rechaza', async () => {
    const result = `a\u0000\ud800${'😀'.repeat(25_000)}`
    const { worker, db, clock } = setup(async () => ({ kind: 'terminada', status: 'hecha', result }))
    db.add(1)
    worker.start()
    await clock.advance(0)
    const saved = db.order()?.result ?? ''
    expect(saved).toBe(`a${'😀'.repeat(19_999)}`)
    await worker.stop()
  })

  it('si el ejecutor lanza sin efectos queda fallida con un texto fijo', async () => {
    const { worker, db, clock, entries } = setup(async () => {
      throw new Error('token=abc123')
    })
    db.add(1)
    worker.start()
    await clock.advance(0)
    expect(db.order()).toMatchObject({ status: 'fallida', result: 'No se pudo completar la orden.' })
    expect(JSON.stringify(entries)).not.toContain('abc123')
    await worker.stop()
  })

  it('una respuesta que no se entiende cuenta como fallo del ejecutor', async () => {
    const { worker, db, clock } = setup(async () => ({ kind: 'otra' }) as unknown as Outcome)
    db.add(1)
    worker.start()
    await clock.advance(0)
    expect(db.order()?.status).toBe('fallida')
    await worker.stop()
  })

  it('con Claude en su límite vuelve a la cola y se reclama a los 30 minutos', async () => {
    let runs = 0
    const { worker, db, clock } = setup(async () =>
      (runs += 1) === 1 ? { kind: 'reintentar', delaySeconds: 1800 } : done,
    )
    db.add(1)
    worker.start()
    await clock.advance(0)
    expect(db.order()?.status).toBe('en_cola')
    await clock.advance(29 * MINUTE)
    expect(runs).toBe(1)
    await clock.advance(2 * MINUTE)
    expect(runs).toBe(2)
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })

  it('si no puede leer las aprobaciones devuelve la orden sin ejecutarla', async () => {
    let runs = 0
    const { worker, db, clock } = setup(async () => {
      runs += 1
      return done
    })
    db.add(1)
    db.faults.approvalsFor = ['antes']
    worker.start()
    await clock.advance(0)
    expect(runs).toBe(0)
    expect(db.order()?.status).toBe('en_cola')
    await clock.advance(5 * MINUTE)
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })

  it('un fallo del historial no frena nada ni repite el efecto', async () => {
    const sent: unknown[] = []
    const { worker, db, clock } = withApproved(sender(sent), {
      history: {
        add: () => {
          throw new Error('disco lleno')
        },
      },
    })
    worker.start()
    await clock.advance(5 * MINUTE)
    expect(sent).toEqual([PREVIEW])
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })
})

describe('ejecutor · reserva', () => {
  it('la renueva cada 40 segundos mientras ejecuta', async () => {
    const finished = gate()
    const { worker, db, clock } = setup(async () => {
      await finished.promise
      return done
    })
    db.add(1)
    worker.start()
    await clock.advance(10 * MINUTE)
    expect(db.ops('renew')).toHaveLength(15)
    finished.open()
    await clock.advance(0)
    expect(db.order()?.status).toBe('hecha')
    await clock.advance(MINUTE)
    expect(db.ops('renew')).toHaveLength(15)
    await worker.stop()
  })

  it.each([
    ['cancelada desde otro equipo', (context: ReturnType<typeof setup>) => context.db.cancel(1)],
    ['sin red hasta vencer', (context: ReturnType<typeof setup>) => void (context.db.faults.renew = Array<Fault>(20).fill('antes'))],
    ['con la renovación colgada', (context: ReturnType<typeof setup>) => void (context.db.faults.renew = Array<Fault>(20).fill('colgado'))],
  ])('perdida a mitad (%s): aborta y no hace nada más', async (_name, lose) => {
    const sent: unknown[] = []
    const resume = gate()
    let signal: AbortSignal | undefined
    const context = withApproved(async (job) => {
      signal = job.signal
      await resume.promise
      return sender(sent)(job)
    })
    const { worker, db, clock } = context
    worker.start()
    await clock.advance(0)
    lose(context)
    await clock.advance(2 * MINUTE)
    expect(signal?.aborted).toBe(true)
    resume.open()
    await clock.advance(0)
    expect(sent).toEqual([])
    expect([...db.ops('useApproval'), ...db.ops('finish'), ...db.ops('release')]).toEqual([])
    await worker.stop()
  })

  it('si la computadora durmió y la reserva venció, no ejecuta el efecto', async () => {
    const sent: unknown[] = []
    const resume = gate()
    const { worker, db, clock } = withApproved(async (job) => {
      await resume.promise
      return sender(sent)(job)
    })
    worker.start()
    await clock.advance(0)
    clock.sleep(10 * MINUTE)
    resume.open()
    await flush()
    expect(sent).toEqual([])
    expect([...db.ops('useApproval'), ...db.ops('finish')]).toEqual([])
    await worker.stop()
  })
})

describe('ejecutor · efectos', () => {
  it('ejecuta una vez con exactamente lo firmado, en una copia que no se puede cambiar', async () => {
    const original = { ...PREVIEW, lista: ['a'] }
    let got: unknown
    const { worker, db, clock, entries } = setup(async (job) => {
      const [approval] = job.approvals
      if (!approval) return done
      const content = { ...original, lista: ['a'] }
      const effect = job.withApproval(approval, approval.action, content, async (signed) => {
        got = signed
        return 'enviado'
      })
      content.para = 'eve@example.com'
      content.lista.push('b')
      return { kind: 'terminada', status: 'hecha', result: await effect }
    })
    const id = db.add(1)
    db.approvals.set(uuid(901), approved(id, original))
    worker.start()
    await clock.advance(0)
    expect(got).toEqual(original)
    expect(Object.isFrozen(got)).toBe(true)
    expect(Object.isFrozen((got as { lista: string[] }).lista)).toBe(true)
    expect(db.order()).toMatchObject({ status: 'hecha', result: 'enviado' })
    expect(entries.map((each) => each.action)).toContain('efecto-usado')
    expect(JSON.stringify(entries)).not.toContain('Secreto')
    expect(JSON.stringify(entries)).not.toContain('ana@')
    await worker.stop()
  })

  it('cambiar el destinatario tras aprobar no ejecuta el efecto', async () => {
    const sent: unknown[] = []
    const { worker, db, clock } = withApproved(sender(sent, (preview) => ({ ...preview, para: 'eve@example.com' })))
    worker.start()
    await clock.advance(0)
    expect(sent).toEqual([])
    expect(db.order()).toMatchObject({ status: 'fallida', effectStarted: false })
    await worker.stop()
  })

  it('no usa la aprobación de otra orden', async () => {
    const sent: unknown[] = []
    const { worker, db, clock } = setup(async (job) => sender(sent)({ ...job, approvals: [approved(uuid(2))] }))
    db.add(1)
    worker.start()
    await clock.advance(0)
    expect(sent).toEqual([])
    expect(db.ops('useApproval')).toEqual([])
    await worker.stop()
  })

  it.each([
    ['respuesta perdida', 'despues', 'por_revisar'],
    ['sin red', 'antes', 'en_cola'],
  ] as const)('useApproval con %s: no ejecuta y la base decide', async (_name, fault, status) => {
    const sent: unknown[] = []
    // Aunque el ejecutor se trague el error y diga que todo fue bien.
    const { worker, db, clock } = withApproved(async (job) => {
      await sender(sent)(job).catch(() => {})
      return done
    })
    db.faults.useApproval = [fault]
    worker.start()
    await clock.advance(0)
    expect(sent).toEqual([])
    expect(db.order()?.status).toBe(status)
    expect(db.ops('finish')).toEqual([])
    await worker.stop()
  })

  it.each(['lanza', 'lanza y el ejecutor lo oculta'])('un efecto que %s no se repite y queda por revisar', async (mode) => {
    let attempts = 0
    const { worker, db, clock } = withApproved(async (job) => {
      const [approval] = job.approvals
      if (!approval) return done
      const effect = () =>
        job.withApproval(approval, approval.action, approval.preview, async () => {
          attempts += 1
          throw new Error('no sé si salió')
        })
      if (mode === 'lanza') await effect()
      await effect().catch(() => {})
      await effect().catch(() => {})
      return done
    })
    worker.start()
    await clock.advance(10 * MINUTE)
    expect(attempts).toBe(1)
    expect(db.order()?.status).toBe('por_revisar')
    expect(db.ops('finish')).toEqual([])
    await worker.stop()
  })

  it('un efecto que el ejecutor no espera se termina antes de cerrar', async () => {
    const slow = gate()
    const { worker, db, clock } = withApproved(async (job) => {
      const [approval] = job.approvals
      if (approval) void job.withApproval(approval, approval.action, approval.preview, () => slow.promise).catch(() => {})
      return done
    })
    worker.start()
    await clock.advance(0)
    expect(db.ops('finish')).toEqual([])
    slow.open()
    await clock.advance(0)
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })

  it('después de terminar ya no se puede pedir nada', async () => {
    let job: Job | undefined
    const sent: unknown[] = []
    const { worker, db, clock } = setup(async (each) => {
      job = each
      return done
    })
    db.add(1)
    worker.start()
    await clock.advance(0)
    await expect(job?.withApproval(approved(uuid(1)), 'correo-enviar', PREVIEW, async () => sent.push(1))).rejects.toThrow()
    await expect(job?.requestApproval({ action: 'a', preview: {} })).rejects.toThrow()
    expect(sent).toEqual([])
    await worker.stop()
  })

  it('un efecto con una orden que ya tenía efectos y falla queda por revisar', async () => {
    const { worker, db, clock } = setup(async () => {
      throw new Error('x')
    })
    db.add(1, { effectStarted: true })
    worker.start()
    await clock.advance(0)
    expect(db.order()?.status).toBe('por_revisar')
    await worker.stop()
  })
})

describe('ejecutor · pedir aprobación', () => {
  const ask: Execute = async (job) => {
    await job.requestApproval({ action: 'correo-enviar', preview: PREVIEW })
    return { kind: 'espera_aprobacion' }
  }

  it('la pide firmada y suelta la orden', async () => {
    const { worker, db, clock, entries } = setup(ask)
    db.add(1)
    worker.start()
    await clock.advance(5 * MINUTE)
    expect(db.order()?.status).toBe('espera_aprobacion')
    expect([...db.approvals.values()]).toMatchObject([
      { preview: PREVIEW, payloadHash: payloadHash('correo-enviar', PREVIEW, sha256) },
    ])
    expect([...db.ops('finish'), ...db.ops('release'), ...db.ops('renew')]).toEqual([])
    expect(entries.map((each) => each.action)).toEqual(['orden-reclamada', 'aprobacion-pedida'])
    expect(JSON.stringify(entries)).not.toContain('Secreto')
    await worker.stop()
  })

  it('con la respuesta perdida reintenta con el mismo id y no duplica', async () => {
    const { worker, db, clock } = setup(ask)
    db.add(1)
    db.faults.requestApproval = ['despues', 'antes']
    worker.start()
    await clock.advance(MINUTE)
    const ids = db.ops('requestApproval').map((call) => (call.args[0] as { id: string }).id)
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(1)
    expect(db.approvals.size).toBe(1)
    expect(db.order()?.status).toBe('espera_aprobacion')
    await worker.stop()
  })

  it('sin red, la orden vuelve a la cola y nunca queda fallida', async () => {
    const { worker, db, clock } = setup(ask)
    db.add(1)
    db.faults.requestApproval = Array<Fault>(10).fill('antes')
    worker.start()
    await clock.advance(MINUTE)
    expect(db.order()?.status).toBe('en_cola')
    expect(db.ops('finish')).toEqual([])
    await worker.stop()
  })
})

describe('ejecutor · cerrar', () => {
  it('con la respuesta perdida repite el mismo cierre', async () => {
    let runs = 0
    const { worker, db, clock } = setup(async () => {
      runs += 1
      return done
    })
    db.add(1)
    db.faults.finish = ['despues', 'antes']
    worker.start()
    await clock.advance(5 * MINUTE)
    expect(db.ops('finish')).toHaveLength(3)
    expect(db.order()).toMatchObject({ status: 'hecha', result: 'listo' })
    expect(runs).toBe(1)
    await worker.stop()
  })

  it('los reintentos tienen tope', async () => {
    const { worker, db, clock } = setup(async () => done)
    db.add(1)
    db.faults.finish = Array<Fault>(100).fill('antes')
    worker.start()
    await clock.advance(MINUTE)
    expect(db.ops('finish').length).toBeLessThanOrEqual(5)
    await worker.stop()
  })
})

describe('ejecutor · stop', () => {
  it('aborta, espera a que termine y devuelve la orden; repetirlo no hace nada', async () => {
    let finished = false
    const { worker, db, clock } = setup(
      (job) =>
        new Promise<Outcome>((_resolve, reject) => {
          job.signal.addEventListener('abort', () => {
            finished = true
            reject(new Error('abortado'))
          })
        }),
    )
    db.add(1)
    db.add(2)
    worker.start()
    await clock.advance(0)
    const stopping = [worker.stop(), worker.stop()]
    await clock.advance(0)
    await Promise.all(stopping)
    await worker.stop()
    expect(finished).toBe(true)
    expect(db.order(1)?.status).toBe('en_cola')
    expect(db.ops('release').map((call) => call.args[1])).toEqual([0])
    expect(db.ops('finish')).toEqual([])
    await clock.advance(10 * MINUTE)
    expect(db.ops('claim')).toHaveLength(1)
  })

  it('si el ejecutor no hace caso, devuelve la orden al llegar al tope y bloquea sus efectos', async () => {
    const sent: unknown[] = []
    const resume = gate()
    const { worker, db, clock } = withApproved(async (job) => {
      await resume.promise
      return sender(sent)(job)
    })
    worker.start()
    await clock.advance(0)
    const stopping = worker.stop()
    await clock.advance(MINUTE)
    await stopping
    expect(db.order()?.status).toBe('en_cola')
    resume.open()
    await clock.advance(0)
    expect(sent).toEqual([])
    expect(db.ops('release')).toHaveLength(1)
  })

  it('detenido con un efecto a medias, queda por revisar', async () => {
    const { worker, db, clock } = withApproved(async (job) => {
      const [approval] = job.approvals
      if (approval) await job.withApproval(approval, approval.action, approval.preview, () => new Promise<void>(() => {}))
      return done
    })
    worker.start()
    await clock.advance(0)
    const stopping = worker.stop()
    await clock.advance(MINUTE)
    await stopping
    expect(db.order()?.status).toBe('por_revisar')
  })

  it('si el reclamo llega después de parar, devuelve la orden sin ejecutarla', async () => {
    let runs = 0
    const { worker, db, clock } = setup(async () => {
      runs += 1
      return done
    })
    db.add(1)
    worker.start()
    const stopping = worker.stop()
    await clock.advance(0)
    await stopping
    expect(runs).toBe(0)
    expect(db.order()?.status).toBe('en_cola')
  })

  it('sin nada en curso termina enseguida y no vuelve a arrancar', async () => {
    const { worker, db, clock } = setup(async () => done)
    await worker.stop()
    worker.start()
    await clock.advance(MINUTE)
    expect(db.ops('claim')).toEqual([])
  })
})

/** Pide permiso para algo distinto de lo ya aprobado. */
const again = (job: Job) => job.requestApproval({ action: 'correo-enviar', preview: { ...PREVIEW, asunto: 'Otra vez' } })

/** La primera aprobación, con un efecto a medida. */
function use<T>(job: Job, effect: () => Promise<T>, n = 0): Promise<T> {
  const approval = job.approvals[n]
  if (!approval) return Promise.reject(new Error('sin aprobación'))
  return job.withApproval(approval, approval.action, approval.preview, effect)
}

describe('ejecutor · tras un efecto dudoso no se vuelve a pedir', () => {
  it('el efecto lanza, el ejecutor lo oculta y pide otra aprobación: queda por revisar y no se crea', async () => {
    let asked: unknown
    const { worker, db, clock } = withApproved(async (job) => {
      await use(job, async () => {
        throw new Error('no sé si salió')
      }).catch(() => {})
      asked = await again(job).catch(() => 'negada')
      return { kind: 'espera_aprobacion' }
    })
    worker.start()
    await clock.advance(0)
    expect(asked).toBe('negada')
    expect(db.ops('requestApproval')).toEqual([])
    expect(db.approvals.size).toBe(1)
    expect(db.order()?.status).toBe('por_revisar')
    await worker.stop()
  })

  it('tampoco cuando useApproval quedó sin respuesta', async () => {
    const { worker, db, clock } = withApproved(async (job) => {
      await use(job, async () => {}).catch(() => {})
      await again(job).catch(() => {})
      return { kind: 'espera_aprobacion' }
    })
    db.faults.useApproval = ['despues']
    worker.start()
    await clock.advance(0)
    expect(db.ops('requestApproval')).toEqual([])
    expect(db.order()?.status).toBe('por_revisar')
    await worker.stop()
  })

  it('una petición hecha a la vez que un efecto que falla no llega a la base', async () => {
    const { worker, db, clock } = withApproved(async (job) => {
      const effect = use(job, async () => {
        throw new Error('no sé si salió')
      })
      await Promise.allSettled([effect, again(job)])
      return { kind: 'espera_aprobacion' }
    })
    worker.start()
    await clock.advance(0)
    expect(db.ops('requestApproval')).toEqual([])
    expect(db.order()?.status).toBe('por_revisar')
    await worker.stop()
  })
})

describe('ejecutor · pedir permiso y ejecutar a la vez', () => {
  it('con la petición en marcha no entra ningún efecto', async () => {
    let ran = false
    const { worker, db, clock } = withApproved(async (job) => {
      const asked = again(job)
      const effect = use(job, async () => {
        ran = true
      })
      await Promise.allSettled([asked, effect])
      return { kind: 'espera_aprobacion' }
    })
    worker.start()
    await clock.advance(0)
    expect(ran).toBe(false)
    expect(db.ops('useApproval')).toEqual([])
    expect(db.order()?.status).toBe('espera_aprobacion')
    await worker.stop()
  })

  it('ni otra petición', async () => {
    const { worker, db, clock } = setup(async (job) => {
      await Promise.allSettled([job.requestApproval({ action: 'a', preview: 1 }), job.requestApproval({ action: 'a', preview: 2 })])
      return { kind: 'espera_aprobacion' }
    })
    db.add(1)
    worker.start()
    await clock.advance(0)
    expect(db.ops('requestApproval')).toHaveLength(1)
    expect(db.approvals.size).toBe(1)
    await worker.stop()
  })

  it('un efecto pedido antes termina antes de que salga la petición', async () => {
    const slow = gate()
    const { worker, db, clock } = withApproved(async (job) => {
      await Promise.all([use(job, () => slow.promise), again(job)])
      return { kind: 'espera_aprobacion' }
    })
    worker.start()
    await clock.advance(0)
    expect(db.ops('requestApproval')).toEqual([])
    slow.open()
    await clock.advance(0)
    expect(db.order()?.status).toBe('espera_aprobacion')
    await worker.stop()
  })

  it('una petición sin await se espera antes de cerrar', async () => {
    const { worker, db, clock } = setup(async (job) => {
      void again(job)
      return done
    })
    db.add(1)
    db.faults.requestApproval = ['antes']
    worker.start()
    await clock.advance(MINUTE)
    expect(db.order()?.status).toBe('espera_aprobacion')
    expect(db.ops('finish')).toEqual([])
    await worker.stop()
  })

  it('tras un no definitivo que no es de reserva se puede seguir', async () => {
    let ran = false
    const { worker, db, clock } = withApproved(async (job) => {
      await again(job).catch(() => {})
      await use(job, async () => {
        ran = true
      })
      return done
    })
    const real = db.queue.requestApproval
    db.queue.requestApproval = async () => {
      throw new QueueError('invalido', 'contenido enorme')
    }
    worker.start()
    await clock.advance(0)
    db.queue.requestApproval = real
    expect(ran).toBe(true)
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })
})

describe('ejecutor · trabajo que no hace caso', () => {
  const hang = () => new Promise<never>(() => {})
  const TIMEOUT = 'La orden superó el tiempo máximo y se detuvo.'

  it.each([
    ['cancelada desde otro equipo', (context: ReturnType<typeof setup>) => context.db.cancel(1), 'cancelada'],
    ['sin red hasta vencer', (context: ReturnType<typeof setup>) => void (context.db.faults.renew = Array<Fault>(3).fill('antes')), 'por_revisar'],
  ])('con la reserva perdida (%s) lo abandona y sigue con la cola', async (_name, lose, status) => {
    let runs = 0
    const context = setup(async () => ((runs += 1) === 1 ? hang() : done))
    const { worker, db, clock } = context
    // Con efectos previos, la que vence queda por revisar y no se vuelve a reclamar.
    db.add(1, { effectStarted: true })
    db.add(2)
    worker.start()
    await clock.advance(0)
    lose(context)
    await clock.advance(5 * MINUTE)
    expect(db.order(2)?.status).toBe('hecha')
    expect(db.order(1)?.status).toBe(status)
    expect([...db.ops('release'), ...db.ops('finish')].map((call) => call.args[0])).toEqual([uuid(2)])
    await worker.stop()
  })

  it('sin efectos, al pasar el tiempo máximo queda fallida y sigue con la siguiente', async () => {
    let runs = 0
    let signal: AbortSignal | undefined
    const { worker, db, clock } = setup(async (job) => {
      if ((runs += 1) > 1) return done
      signal = job.signal
      return hang()
    })
    db.add(1)
    db.add(2)
    worker.start()
    await clock.advance(59 * MINUTE)
    expect(signal?.aborted).toBe(false)
    await clock.advance(2 * MINUTE)
    expect(signal?.aborted).toBe(true)
    expect(db.order(1)).toMatchObject({ status: 'fallida', result: TIMEOUT })
    expect(db.order(2)?.status).toBe('hecha')
    await worker.stop()
  })

  it.each([
    ['un efecto colgado', async (job: Job) => use(job, hang).then(() => done)],
    ['un efecto hecho y el ejecutor colgado', async (job: Job) => use(job, async () => {}).then(hang)],
  ])('con %s, el tiempo máximo la deja por revisar', async (_name, execute) => {
    const { worker, db, clock } = withApproved(
      async (job) => (job.order.id === uuid(1) ? execute(job) : done),
      { maxDurationMs: 5 * MINUTE },
    )
    db.add(2)
    worker.start()
    await clock.advance(10 * MINUTE)
    expect(db.order(1)?.status).toBe('por_revisar')
    expect(db.order(2)?.status).toBe('hecha')
    expect(db.ops('finish').map((call) => call.args[0])).toEqual([uuid(2)])
    await worker.stop()
  })

  it('lo que responda tarde un trabajo abandonado no toca la base, el historial ni la orden siguiente', async () => {
    const late = gate()
    const next = gate()
    let first: Job | undefined
    let ran = 0
    const { worker, db, clock, entries } = withApproved(
      async (job) => {
        if (job.order.id !== uuid(1)) {
          await next.promise
          return done
        }
        first = job
        await use(job, async () => {
          await late.promise
          throw new Error('tarde')
        })
        return done
      },
      { maxDurationMs: 5 * MINUTE },
    )
    db.add(2)
    worker.start()
    await clock.advance(6 * MINUTE)
    expect(db.order(1)?.status).toBe('por_revisar')
    expect(db.order(2)?.status).toBe('en_curso')
    const calls = db.calls.filter((call) => call.op !== 'renew').length
    const noted = entries.length
    late.open()
    await expect(again(first as Job)).rejects.toThrow()
    await expect(use(first as Job, async () => void (ran += 1))).rejects.toThrow()
    await flush()
    expect(ran).toBe(0)
    expect(db.calls.filter((call) => call.op !== 'renew')).toHaveLength(calls)
    expect(entries).toHaveLength(noted)
    await clock.advance(0)
    next.open()
    await clock.advance(0)
    expect(db.order(2)?.status).toBe('hecha')
    await worker.stop()
  })

  it('un useApproval que responde tarde no ejecuta nada', async () => {
    const answer = gate()
    let ran = false
    let runs = 0
    const { worker, db, clock } = withApproved(
      async (job) => {
        // Devuelta a la cola se vuelve a reclamar: la segunda vez se aplaza.
        if ((runs += 1) > 1) return { kind: 'reintentar', delaySeconds: 3600 }
        await use(job, async () => {
          ran = true
        })
        return done
      },
      { maxDurationMs: 5 * MINUTE },
    )
    const real = db.queue.useApproval
    db.queue.useApproval = async (...args) => {
      await answer.promise
      return real(...args)
    }
    worker.start()
    await clock.advance(6 * MINUTE)
    expect(db.order()?.status).toBe('en_cola')
    answer.open()
    await clock.advance(0)
    expect(ran).toBe(false)
    expect(db.order()?.status).toBe('en_cola')
    await worker.stop()
  })

  it('stop no tarda más que el tope aunque nada haga caso', async () => {
    const { worker, db, clock } = withApproved((job) => use(job, hang).then(() => done))
    worker.start()
    await clock.advance(0)
    let stopped = false
    void worker.stop().then(() => (stopped = true))
    await clock.advance(10_000)
    expect(stopped).toBe(true)
    expect(db.order()?.status).toBe('por_revisar')
  })
})

describe('ejecutor · solo las aprobaciones de la orden', () => {
  it('un «no existe» de useApproval es de la aprobación: la orden sigue siendo suya', async () => {
    const { worker, db, clock } = withApproved((job) => use(job, async () => done))
    db.queue.useApproval = async () => {
      throw new QueueError('otro', 'No existe esa aprobación', 'no_existe')
    }
    worker.start()
    await clock.advance(0)
    expect(db.order()?.status).toBe('fallida')
    await worker.stop()
  })

  it.each(['pendiente', 'rechazada', 'usada', 'desconocida'] as const)(
    'no llama a la base con una %s, aunque el ejecutor cambie la lista',
    async (status) => {
      let ran = false
      const { worker, db, clock } = setup(async (job) => {
        const forged = { ...approved(uuid(1)), status: 'aprobada' as const }
        job.approvals.forEach((each) => (each.status = 'aprobada'))
        job.approvals.push(forged)
        await job
          .withApproval(forged, forged.action, forged.preview, async () => {
            ran = true
          })
          .catch(() => {})
        return done
      })
      const id = db.add(1)
      if (status !== 'desconocida') db.approvals.set(uuid(901), { ...approved(id), status })
      worker.start()
      await clock.advance(0)
      expect(ran).toBe(false)
      expect(db.ops('useApproval')).toEqual([])
      await worker.stop()
    },
  )
})

describe('ejecutor · efectos en serie', () => {
  function withTwo(execute: Execute) {
    const context = withApproved(execute)
    context.db.approvals.set(uuid(902), approved(uuid(1), { ...PREVIEW, asunto: 'Dos' }, 2))
    return context
  }

  it('el segundo no empieza hasta que acaba el primero', async () => {
    const slow = gate()
    const log: string[] = []
    const { worker, db, clock } = withTwo(async (job) => {
      await Promise.all([
        use(job, async () => {
          log.push('uno')
          await slow.promise
          log.push('fin uno')
        }),
        use(job, async () => void log.push('dos'), 1),
      ])
      return done
    })
    worker.start()
    await clock.advance(0)
    expect(log).toEqual(['uno'])
    expect(db.ops('useApproval')).toHaveLength(1)
    slow.open()
    await clock.advance(0)
    expect(log).toEqual(['uno', 'fin uno', 'dos'])
    expect(db.order()?.status).toBe('hecha')
    await worker.stop()
  })

  it('si el primero falla, el segundo no se usa ni se ejecuta', async () => {
    let second = false
    const { worker, db, clock } = withTwo(async (job) => {
      await Promise.allSettled([
        use(job, async () => {
          throw new Error('no sé si salió')
        }),
        use(job, async () => void (second = true), 1),
      ])
      return done
    })
    worker.start()
    await clock.advance(0)
    expect(second).toBe(false)
    expect(db.ops('useApproval')).toHaveLength(1)
    expect(db.order()?.status).toBe('por_revisar')
    await worker.stop()
  })
})

describe('busy', () => {
  it('solo mientras ejecuta una orden', async () => {
    let finish: (outcome: Outcome) => void = () => {}
    const { worker, db, clock } = setup(() => new Promise<Outcome>((resolve) => (finish = resolve)))
    worker.start()
    await flush()
    expect(worker.busy()).toBe(false)
    db.add(1)
    await clock.advance(MINUTE)
    expect(worker.busy()).toBe(true)
    finish({ kind: 'terminada', status: 'hecha', result: 'ok' })
    await flush()
    expect(worker.busy()).toBe(false)
    await worker.stop()
  })
})
