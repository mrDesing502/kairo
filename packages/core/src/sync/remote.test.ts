import { describe, expect, it } from 'vitest'
import { createRecord } from '../record/record.js'
import { createClock } from '../record/stamp.js'
import { createSupabaseRemote, RemoteError, type RpcClient, type RpcResult } from './remote.js'

const record = createRecord<Record<string, unknown>>(
  'task', 'a', { title: 'x' }, createClock('pc', () => 1000), '2026-12-27T16:00:00.000Z',
)

function client(result: Partial<RpcResult>) {
  const calls: [string, unknown][] = []
  const rpc: RpcClient = {
    async rpc(fn, args) {
      calls.push([fn, args])
      return { data: null, error: null, status: 200, ...result }
    },
  }
  return { calls, remote: createSupabaseRemote(rpc) }
}

describe('createSupabaseRemote', () => {
  it('envía con push_records', async () => {
    const { calls, remote } = client({ status: 204 })
    await remote.push([record])
    expect(calls).toEqual([['push_records', { p_records: [record] }]])
  })

  it('descarga, convierte created_at y devuelve el cursor', async () => {
    const row = {
      kind: 'task', id: 'a', created_at: '2026-12-27T10:00:00-06:00',
      fields: record.fields, stamps: record.stamps, seq: 12,
    }
    const { calls, remote } = client({ data: [row] })
    expect(await remote.pull(4)).toEqual({ records: [record], cursor: 12 })
    expect(calls).toEqual([['pull_records', { p_after: 4, p_limit: 200 }]])
  })

  it('una fila rara se devuelve tal cual, sin tumbar la página', async () => {
    const odd = { kind: 'task', id: 'b', created_at: 'ayer', seq: 3 }
    const { remote } = client({ data: [odd, null] })
    expect(await remote.pull(0)).toEqual({ records: [odd, null], cursor: 3 })
  })

  it('sin filas conserva el cursor', async () => {
    expect(await client({ data: [] }).remote.pull(9)).toEqual({ records: [], cursor: 9 })
  })

  it('rechaza una respuesta que no es una lista', async () => {
    await expect(client({ data: 'hola' }).remote.pull(0)).rejects.toMatchObject({ reason: 'otro' })
  })

  it.each([
    [540, '', 'pausado'],
    [400, 'KA004', 'reloj'],
    [400, 'KA005', 'lleno'],
    [401, '', 'sin_sesion'],
    [403, '42501', 'sin_sesion'],
    [400, 'PGRST301', 'sin_sesion'],
    [0, '', 'sin_conexion'],
    [400, '22023', 'invalido'],
    [400, '22P02', 'invalido'],
    [400, '22P05', 'invalido'],
    [500, 'XX000', 'otro'],
  ] as const)('estado %i y código «%s» es %s', async (status, code, reason) => {
    const { remote } = client({ status, error: { code, message: 'x' } })
    await expect(remote.push([record])).rejects.toMatchObject({ reason })
    await expect(remote.pull(0)).rejects.toBeInstanceOf(RemoteError)
  })

  it('pide la hora del servidor y rechaza una que no sea un número', async () => {
    expect(await client({ data: 1700000000000 }).remote.now()).toBe(1700000000000)
    await expect(client({ data: 'ahora' }).remote.now()).rejects.toMatchObject({ reason: 'otro' })
  })

  it('un fallo de fetch es sin conexión', async () => {
    const remote = createSupabaseRemote({ rpc: () => Promise.reject(new TypeError('fetch failed')) })
    await expect(remote.push([record])).rejects.toMatchObject({ reason: 'sin_conexion' })
  })
})
