import { createClock, createMemoryStore } from '@kairo/core'
import { AccountMismatchError } from '@kairo/agent'
import { describe, expect, it } from 'vitest'
import { createCloud, type CloudClient } from './cloud.js'

function setup(result: Awaited<ReturnType<CloudClient['auth']['signInWithPassword']>>, bound = 'u1') {
  const log: string[] = []
  const client: CloudClient = {
    auth: {
      signInWithPassword: async () => result,
      signOut: async () => log.push('salir'),
    },
    async rpc(fn) {
      log.push(fn)
      return { data: fn === 'server_now' ? 0 : [], error: null, status: 200 }
    },
  }
  const store = Object.assign(createMemoryStore(), {
    bindAccount(_url: string, userId: string) {
      if (userId !== bound) throw new AccountMismatchError()
    },
  })
  const cloud = createCloud({ client, url: 'http://127.0.0.1:1', store, clock: createClock('pc', () => 1) })
  return { cloud, log }
}

const ok = { data: { user: { id: 'u1' } }, error: null }

describe('createCloud', () => {
  it('no sincroniza sin haber entrado', async () => {
    const { cloud, log } = setup(ok)
    expect(await cloud.syncNow()).toBe('sin_sesion')
    expect(log).toEqual([])
  })

  it('entra y sincroniza', async () => {
    const { cloud, log } = setup(ok)
    expect(await cloud.signIn('a@example.com', 'x')).toBeNull()
    expect(await cloud.syncNow()).toBe('al_dia')
    expect(log).toContain('pull_records')
  })

  it('rechaza otra cuenta, cierra esa sesión y no sincroniza', async () => {
    const { cloud, log } = setup(ok, 'otro')
    expect(await cloud.signIn('a@example.com', 'x')).toContain('otra cuenta')
    expect(await cloud.syncNow()).toBe('sin_sesion')
    expect(log).toEqual(['salir'])
  })

  it.each([
    [{ status: 400, message: 'Invalid login credentials' }, 'incorrectos'],
    [{ status: 0, message: 'fetch failed' }, 'Sin conexión'],
    [{ status: 540, message: 'paused' }, 'pausado'],
    [{ status: 500, message: 'boom' }, 'No pude entrar'],
  ])('explica el fallo %o', async (error, text) => {
    const { cloud } = setup({ data: { user: null }, error })
    expect(await cloud.signIn('a@example.com', 'x')).toContain(text)
  })
})
