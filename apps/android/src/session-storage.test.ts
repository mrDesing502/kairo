import { describe, expect, it } from 'vitest'
import { createChunkedStorage, type SecureValues } from './session-storage'

/** Como SecureStore: claves limitadas, valores de 2048 bytes y UTF-8 en el puente. `cutAfter` simula un corte. */
function fake() {
  const values = new Map<string, string>()
  let budget = Infinity
  const write = () => {
    if (budget-- <= 0) throw new Error('corte')
  }
  const secure: SecureValues = {
    async getItemAsync(key) {
      return values.get(key) ?? null
    },
    async setItemAsync(key, value) {
      if (!/^[\w.-]+$/.test(key)) throw new Error('clave inválida')
      if (Buffer.byteLength(value) > 2048) throw new Error('demasiado grande')
      write()
      values.set(key, Buffer.from(value, 'utf8').toString('utf8'))
    },
    async deleteItemAsync(key) {
      write()
      values.delete(key)
    },
  }
  return {
    values,
    secure,
    cutAfter: (writes: number) => (budget = writes),
    restore: () => (budget = Infinity),
  }
}

const long = (letter: string) => letter.repeat(3000)

describe('sesión troceada', () => {
  it('guarda, lee y borra valores grandes sin pasar el límite', async () => {
    const { secure, values } = fake()
    const storage = createChunkedStorage(secure)
    const value = `${'ñ€😀'.repeat(900)}fin`
    expect(await storage.getItem('sesion')).toBeNull()
    await storage.setItem('sesion', value)
    expect(await storage.getItem('sesion')).toBe(value)
    await storage.removeItem('sesion')
    expect(await storage.getItem('sesion')).toBeNull()
    expect(values.size).toBe(0)
  })

  it('al acortar no deja trozos viejos', async () => {
    const { secure, values } = fake()
    const storage = createChunkedStorage(secure)
    await storage.setItem('sesion', long('a'))
    await storage.setItem('sesion', 'corta')
    expect(await storage.getItem('sesion')).toBe('corta')
    expect(values.size).toBe(2)
  })

  it('un corte en cualquier paso deja el valor viejo o el nuevo, nunca una mezcla', async () => {
    for (let cut = 0; cut < 30; cut += 1) {
      const { secure, values, cutAfter, restore } = fake()
      const storage = createChunkedStorage(secure)
      await storage.setItem('sesion', long('a'))
      cutAfter(cut)
      await storage.setItem('sesion', long('b')).catch(() => undefined)
      restore()
      expect([long('a'), long('b')]).toContain(await createChunkedStorage(secure).getItem('sesion'))
      // Los restos de un corte se limpian en las escrituras siguientes.
      await storage.setItem('sesion', 'x')
      await storage.setItem('sesion', 'y')
      expect(values.size).toBe(2)
    }
  })

  it('un corte al cerrar sesión no revive una mezcla y se puede repetir', async () => {
    for (let cut = 0; cut < 10; cut += 1) {
      const { secure, values, cutAfter, restore } = fake()
      const storage = createChunkedStorage(secure)
      await storage.setItem('sesion', long('a'))
      cutAfter(cut)
      await storage.removeItem('sesion').catch(() => undefined)
      restore()
      expect([long('a'), null]).toContain(await storage.getItem('sesion'))
      await storage.removeItem('sesion')
      expect(values.size).toBe(0)
    }
  })

  it('las operaciones simultáneas se hacen en orden', async () => {
    const { secure } = fake()
    const storage = createChunkedStorage(secure)
    const writes = [storage.setItem('sesion', long('a')), storage.setItem('sesion', long('b'))]
    const read = storage.getItem('sesion')
    await Promise.all(writes)
    expect(await read).toBe(long('b'))
  })

  it('si falta un trozo responde que no hay sesión', async () => {
    const { secure, values } = fake()
    const storage = createChunkedStorage(secure)
    await storage.setItem('sesion', long('a'))
    values.delete([...values.keys()].find((key) => key.endsWith('.1')) ?? '')
    expect(await storage.getItem('sesion')).toBeNull()
  })
})
