import { describe, expect, it } from 'vitest'
import { setTimeout as sleep } from 'node:timers/promises'
import { rememberRequest, wasRequestedHere } from './requests.js'

const sha256 = (text: string) => `h:${text}`.slice(-128)
const order = (id: string) => ({ id, type: 'trabajo', project: 'juguete', request: `pedido ${id}` })

/** Un almacén que tarda: deja que dos escrituras se crucen. */
function slow() {
  const values = new Map<string, string>()
  return {
    async get(key: string) {
      const value = values.get(key) ?? null
      await sleep(5)
      return value
    },
    async set(key: string, value: string) {
      values.set(key, value)
    },
  }
}

describe('lo pedido en este equipo', () => {
  it('dos anotaciones simultáneas no pierden entradas', async () => {
    const local = slow()
    await Promise.all([rememberRequest(local, order('a'), sha256), rememberRequest(local, order('b'), sha256)])
    expect(await wasRequestedHere(local, order('a'), sha256)).toBe(true)
    expect(await wasRequestedHere(local, order('b'), sha256)).toBe(true)
  })
})
