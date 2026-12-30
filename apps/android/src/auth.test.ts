import { createMemoryStore } from '@kairo/core'
import { describe, expect, it, vi } from 'vitest'
import { checkSession, createFetch, createAuth, guardAccount, readStoredUser, type AuthClient } from './auth'
import { AccountMismatchError } from './store/expo-store'

type SignIn = Awaited<ReturnType<AuthClient['signInWithPassword']>>

function setup(signIn: SignIn = { data: { user: { id: 'u1' } }, error: null }, bound = 'u1') {
  const client = {
    signInWithPassword: vi.fn(async () => signIn),
    signOut: vi.fn(async () => ({ error: null })),
  }
  const store = {
    ...createMemoryStore(),
    bindAccount: vi.fn(async (_url: string, userId: string) => {
      if (userId !== bound) throw new AccountMismatchError()
    }),
  }
  return { client, store, auth: createAuth({ client, store, url: 'https://a.example' }) }
}

describe('entrar', () => {
  it('entra y liga la base a la cuenta', async () => {
    const { auth, store } = setup()
    expect(await auth.signIn(' a@example.com ', 'clave')).toBeNull()
    expect(store.bindAccount).toHaveBeenCalledWith('https://a.example', 'u1')
  })

  it.each([
    [0, 'Sin conexión'],
    [400, 'incorrectos'],
    [540, 'pausado'],
    [503, 'No pude entrar'],
  ])('explica el estado %i', async (status, text) => {
    const { auth } = setup({ data: { user: null }, error: { status, message: 'x' } })
    expect(await auth.signIn('a@example.com', 'clave')).toContain(text)
  })

  it('pide los dos datos sin llamar a la red', async () => {
    const { auth, client } = setup()
    expect(await auth.signIn('', 'x')).toContain('correo')
    expect(client.signInWithPassword).not.toHaveBeenCalled()
  })

  it('con otra cuenta cierra la sesión y avisa', async () => {
    const { auth, client } = setup({ data: { user: { id: 'otro' } }, error: null })
    expect(await auth.signIn('a@example.com', 'clave')).toContain('otra cuenta')
    expect(client.signOut).toHaveBeenCalledWith({ scope: 'local' })
  })
})

describe('la cuenta se comprueba antes de guardar la sesión', () => {
  const session = (id: string) => JSON.stringify({ access_token: 't', refresh_token: 'r', user: { id } })
  function guarded() {
    const { store } = setup()
    const inner = { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}), removeItem: vi.fn(async () => {}) }
    return { inner, storage: guardAccount(inner, 'k', (id) => store.bindAccount('https://a.example', id)) }
  }

  it('la de otra cuenta nunca se guarda', async () => {
    const { inner, storage } = guarded()
    await expect(storage.setItem('k', session('otro'))).rejects.toThrow(AccountMismatchError)
    expect(inner.setItem).not.toHaveBeenCalled()
  })

  it('la de la misma cuenta sí, y lo que no es una sesión pasa igual', async () => {
    const { inner, storage } = guarded()
    await storage.setItem('k', session('u1'))
    await storage.setItem('k-otra', 'x')
    expect(inner.setItem.mock.calls).toEqual([['k', session('u1')], ['k-otra', 'x']])
  })

  it('una sesión que no se entiende no se guarda', async () => {
    const { inner, storage } = guarded()
    await expect(storage.setItem('k', '{}')).rejects.toThrow()
    expect(inner.setItem).not.toHaveBeenCalled()
  })
})

describe('sesión guardada', () => {
  const storage = (value: string | null) => ({ getItem: async () => value })

  it('se lee sin red', async () => {
    const saved = JSON.stringify({ access_token: 't', refresh_token: 'r', user: { id: 'u1' } })
    expect(await readStoredUser(storage(saved), 'k')).toBe('u1')
  })

  it.each([null, '{mal', '{"user":{}}', '{"user":{"id":"u1"}}'])('%s no es una sesión', async (value) => {
    expect(await readStoredUser(storage(value), 'k')).toBeNull()
  })

  it.each([
    [{ data: { session: {} }, error: null }, 'ok'],
    [{ data: { session: null }, error: null }, 'sin_sesion'],
    [{ data: { session: null }, error: { name: 'AuthRetryableFetchError', status: 0 } }, 'sin_conexion'],
    [{ data: { session: null }, error: { name: 'AuthApiError', status: 400 } }, 'sin_sesion'],
  ])('comprueba %j', async (result, expected) => {
    expect(await checkSession(async () => result, () => false)).toBe(expected)
  })

  it('distingue el proyecto pausado', async () => {
    const error = { name: 'AuthRetryableFetchError', status: 0 }
    expect(await checkSession(async () => ({ data: { session: null }, error }), () => true)).toBe('pausado')
  })
})

describe('red', () => {
  const refresh = 'https://a.example/auth/v1/token?grant_type=refresh_token'

  it.each([429, 540])('un %i al renovar no borra la sesión: cuenta como fallo de red', async (status) => {
    const net = createFetch(async () => new Response('{}', { status }))
    await expect(net.fetch(refresh)).rejects.toThrow()
    expect(net.paused()).toBe(status === 540)
  })

  it('lo demás pasa igual y olvida la pausa', async () => {
    let status = 540
    const net = createFetch(async () => new Response('{}', { status }))
    expect((await net.fetch('https://a.example/rest/v1/rpc/x')).status).toBe(540)
    expect(net.paused()).toBe(true)
    status = 200
    await net.fetch(refresh)
    expect(net.paused()).toBe(false)
  })

  it('corta una petición que no responde', async () => {
    const net = createFetch(
      (_input, init) =>
        new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('corte')))),
      5,
    )
    await expect(net.fetch('https://a.example/x')).rejects.toThrow('corte')
  })
})
