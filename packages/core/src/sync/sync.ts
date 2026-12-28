import { canonical } from '../record/canonical.js'
import { recordEnvelopeSchema, type AnyRec } from '../record/record.js'
import type { Clock } from '../record/stamp.js'
import { RemoteError, type Remote, type RemoteErrorReason } from './remote.js'
import { stampsOf, type Store } from './store.js'

export type SyncState = 'al_dia' | 'sincronizando' | 'sin_conexion' | 'sin_sesion' | 'pausado' | 'error'

const BATCH = 200

const STATE_FOR: Record<RemoteErrorReason, SyncState> = {
  sin_conexion: 'sin_conexion',
  sin_sesion: 'sin_sesion',
  pausado: 'pausado',
  invalido: 'error',
  otro: 'error',
}

/** jsonb rechaza el carácter nulo y los sustitutos UTF-16 sueltos. */
function hasUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\u0000') || /\p{Surrogate}/u.test(value)
  if (typeof value !== 'object' || value === null) return false
  return Object.entries(value).some(([key, item]) => hasUnstorableText(key) || hasUnstorableText(item))
}

const sendable = (record: AnyRec) => recordEnvelopeSchema.safeParse(record).success && !hasUnstorableText(record)

export function createSync(store: Store, remote: Remote, clock: Clock): { syncNow(): Promise<SyncState>; state(): SyncState } {
  let state: SyncState = 'al_dia'
  let running: Promise<SyncState> | null = null

  /** Separa lo que se puede leer de lo que se aparta, y adelanta el reloj con todos los sellos. */
  function read(rows: unknown[]): { records: AnyRec[]; unreadable: unknown[] } {
    const records: AnyRec[] = []
    const unreadable: unknown[] = []
    for (const row of rows) {
      for (const stamp of stampsOf(row)) clock.observe(stamp)
      const parsed = recordEnvelopeSchema.safeParse(row)
      if (parsed.success) records.push(parsed.data)
      else unreadable.push(row)
    }
    return { records, unreadable }
  }

  /** Lo que una versión anterior no supo leer quizá ya se puede. */
  async function retryAside() {
    const { records } = read((await store.aside()).remote)
    if (records.length > 0) await store.applyRemote(records, await store.cursor())
  }

  /** Si el servidor rechaza un lote, lo parte hasta aislar al culpable. */
  async function send(batch: AnyRec[]): Promise<void> {
    try {
      await remote.push(batch)
    } catch (error) {
      if (!(error instanceof RemoteError && error.reason === 'invalido')) throw error
      if (batch.length === 1) return store.setAside(batch)
      const half = Math.ceil(batch.length / 2)
      await send(batch.slice(0, half))
      return send(batch.slice(half))
    }
    await store.markSent(batch)
  }

  async function push() {
    // Cada versión se intenta una vez: aunque el almacén falle al marcarla, esto termina.
    const tried = new Set<string>()
    for (;;) {
      const batch = (await store.pending(BATCH)).filter((record) => {
        const version = canonical([record.kind, record.id, record.stamps])
        if (tried.has(version)) return false
        tried.add(version)
        return true
      })
      if (batch.length === 0) return
      const bad = batch.filter((record) => !sendable(record))
      if (bad.length > 0) await store.setAside(bad)
      const good = batch.filter(sendable)
      if (good.length > 0) await send(good)
    }
  }

  async function pull() {
    for (;;) {
      const after = await store.cursor()
      const { records: rows, cursor } = await remote.pull(after)
      const { records, unreadable } = read(rows)
      await store.applyRemote(records, cursor, unreadable)
      if (rows.length === 0 || cursor <= after) return
    }
  }

  async function run(): Promise<SyncState> {
    try {
      await retryAside()
      await push()
      await pull()
      state = 'al_dia'
    } catch (error) {
      state = error instanceof RemoteError ? STATE_FOR[error.reason] : 'error'
    }
    return state
  }

  return {
    syncNow() {
      if (running) return running
      state = 'sincronizando'
      running = run().finally(() => {
        running = null
      })
      return running
    },
    state: () => state,
  }
}
