import type { HistoryEntry } from '@kairo/agent'
import { describe, expect, it } from 'vitest'
import { createWorkControl } from './work.js'

function setup(sweep = async () => {}) {
  const log: string[] = []
  let note: (entry: HistoryEntry) => void = () => {}
  let built = 0
  let working = false
  const control = createWorkControl({
    sweep,
    build(listen) {
      note = listen
      const n = (built += 1)
      return { start: () => void log.push(`start ${n}`), stop: async () => void log.push(`stop ${n}`), busy: () => working }
    },
  })
  const add = (action: string, outcome: string) =>
    note({ at: '2026-12-28T00:00:00.000Z', orderId: 'abcdef12-0000-4000-8000-000000000000', action, target: 'trabajo', outcome })
  const occupy = (value: boolean) => (working = value)
  return { control, log, add, occupy }
}

describe('control del ejecutor', () => {
  it('no arranca dos, y pausar y seguir usan uno nuevo', async () => {
    const { control, log } = setup()
    expect(control.status()).toMatch(/\/entrar/)
    control.start()
    control.start()
    await control.pause()
    expect(control.status()).toMatch(/pausado/i)
    control.start()
    control.resume()
    await control.stop()
    expect(log).toEqual(['start 1', 'stop 1', 'start 2', 'stop 2'])
  })

  it('pausado antes de entrar, no arranca al entrar; y seguir sin entrar tampoco', async () => {
    const { control, log } = setup()
    await control.pause()
    control.start()
    expect(log).toEqual([])
    await control.stop()
    control.resume()
    expect(log).toEqual([])
  })

  it('barre las copias viejas una vez, y si falla arranca igual', async () => {
    let swept = 0
    const { control, log } = setup(async () => {
      swept += 1
      throw new Error('sin permiso')
    })
    control.start()
    await control.stop()
    control.start()
    expect([swept, log.filter((each) => each.startsWith('start')).length]).toEqual([1, 2])
  })

  it('está ocupado solo si su ejecutor lo está', async () => {
    const { control, occupy } = setup()
    occupy(true)
    expect(control.busy()).toBe(false)
    control.start()
    expect(control.busy()).toBe(true)
    await control.pause()
    expect(control.busy()).toBe(false)
  })

  it('avisa cuando una orden espera aprobación o termina, una sola vez', () => {
    const { control, add } = setup()
    control.start()
    add('orden-reclamada', 'en curso')
    add('aprobacion-pedida', 'en espera')
    add('orden-terminada', 'hecha')
    add('orden-devuelta', 'por_revisar')
    add('orden-devuelta', 'en_cola')
    expect(control.notices()).toEqual([
      expect.stringContaining('/aprobar abcdef12'),
      expect.stringContaining('abcdef12 terminó: hecha'),
      expect.stringContaining('por revisar'),
    ])
    expect(control.notices()).toEqual([])
  })
})
