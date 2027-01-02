import type { AnyRec } from '../record/record.js'

export interface Remote {
  /** La hora del servidor, en ms. */
  now(): Promise<number>
  push(recs: AnyRec[]): Promise<void>
  /** Las filas llegan sin validar: una rara no debe tumbar la página. */
  pull(after: number): Promise<{ records: unknown[]; cursor: number }>
}

export type RemoteErrorReason = 'sin_conexion' | 'sin_sesion' | 'pausado' | 'reloj' | 'lleno' | 'invalido' | 'otro'

export class RemoteError extends Error {
  constructor(
    readonly reason: RemoteErrorReason,
    message: string = reason,
  ) {
    super(message)
    this.name = 'RemoteError'
  }
}

export type RpcResult = { data: unknown; error: { code?: string; message: string } | null; status: number }

/** Lo único que se usa de `SupabaseClient`, para que core no dependa de supabase-js. */
export interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<RpcResult>
}

const PAGE = 200
const INVALID = new Set(['22023', '22P02', '22P05'])
const NO_SESSION = new Set(['42501', 'PGRST301'])

export function reasonFor(status: number, code: string): RemoteErrorReason {
  if (status === 540) return 'pausado'
  if (status === 401 || NO_SESSION.has(code)) return 'sin_sesion'
  if (status === 0) return 'sin_conexion'
  // `push_records`: hay sellos demasiado adelantados.
  if (code === 'KA004') return 'reloj'
  // Un tope de filas: no es un dato inválido.
  if (code === 'KA005') return 'lleno'
  return INVALID.has(code) ? 'invalido' : 'otro'
}

/** La fila de Postgres con la forma de un registro. Lo que no se entienda se deja igual. */
function toRecord(row: unknown): unknown {
  if (typeof row !== 'object' || row === null) return row
  const { kind, id, created_at, fields, stamps } = row as Record<string, unknown>
  const created = new Date(typeof created_at === 'string' ? created_at : NaN)
  if (Number.isNaN(created.getTime())) return row
  return { kind, id, createdAt: created.toISOString(), fields, stamps }
}

const seqOf = (row: unknown): number => {
  const seq = typeof row === 'object' && row !== null ? (row as { seq?: unknown }).seq : undefined
  return typeof seq === 'number' && Number.isSafeInteger(seq) ? seq : 0
}

export class SupabaseRemote implements Remote {
  constructor(private readonly client: RpcClient) {}

  private async call(fn: string, args: Record<string, unknown>): Promise<unknown> {
    let result: RpcResult
    try {
      result = await this.client.rpc(fn, args)
    } catch (error) {
      throw new RemoteError('sin_conexion', String(error))
    }
    const { data, error, status } = result
    if (error) throw new RemoteError(reasonFor(status, error.code ?? ''), error.message)
    return data
  }

  async now(): Promise<number> {
    const data = await this.call('server_now', {})
    if (typeof data !== 'number' || !Number.isSafeInteger(data) || data < 0) {
      throw new RemoteError('otro', 'Respuesta inesperada al pedir la hora')
    }
    return data
  }

  async push(records: AnyRec[]): Promise<void> {
    await this.call('push_records', { p_records: records })
  }

  async pull(after: number): Promise<{ records: unknown[]; cursor: number }> {
    const data = await this.call('pull_records', { p_after: after, p_limit: PAGE })
    if (!Array.isArray(data)) throw new RemoteError('otro', 'Respuesta inesperada al descargar')
    return { records: data.map(toRecord), cursor: data.reduce<number>((max, row) => Math.max(max, seqOf(row)), after) }
  }
}
