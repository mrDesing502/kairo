import type { SyncState } from '@kairo/core'
import { describe, expect, it } from 'vitest'
import { createSyncController, type AuthCheck } from './sync-controller'

function setup() {
  const world = { online: true, auth: 'ok' as AuthCheck, result: 'al_dia' as SyncState, runs: 0, authChecks: 0 }
  const states: SyncState[] = []
  let release: (() => void) | null = null
  let hold = false
  const controller = createSyncController({
    isOnline: async () => world.online,
    checkSession: async () => {
      world.authChecks += 1
      return world.auth
    },
    sync: async () => {
      world.runs += 1
      if (hold) await new Promise<void>((resolve) => (release = resolve))
      return world.result
    },
    onSettled: (state) => states.push(state),
  })
  return {
    world,
    states,
    controller,
    holdNext: () => (hold = true),
    async release() {
      while (!release) await new Promise((resolve) => setImmediate(resolve))
      hold = false
      release()
      release = null
    },
  }
}

describe('ciclo de sincronización', () => {
  it('sin internet no toca la red', async () => {
    const { world, states, controller } = setup()
    world.online = false
    await controller.request()
    expect(states).toEqual(['sin_conexion'])
    expect([world.authChecks, world.runs]).toEqual([0, 0])
  })

  it.each(['sin_sesion', 'sin_conexion', 'pausado'] as const)('con la sesión en «%s» no sincroniza', async (auth) => {
    const { world, states, controller } = setup()
    world.auth = auth
    await controller.request()
    expect(states).toEqual([auth])
    expect(world.runs).toBe(0)
  })

  it('informa lo que diga la sincronización y convierte un fallo en error', async () => {
    const { world, states, controller } = setup()
    world.result = 'pausado'
    await controller.request()
    world.auth = 'ok'
    const failing = createSyncController({
      isOnline: async () => true,
      checkSession: async () => 'ok',
      sync: async () => Promise.reject(new Error('disco')),
      onSettled: (state) => states.push(state),
    })
    await failing.request()
    expect(states).toEqual(['pausado', 'error'])
  })

  it('lo pedido durante un envío se envía en otra vuelta, una sola', async () => {
    const { world, controller, holdNext, release } = setup()
    holdNext()
    const first = controller.request()
    const second = controller.request()
    const third = controller.request()
    await release()
    await Promise.all([first, second, third])
    expect(world.runs).toBe(2)
  })
})
