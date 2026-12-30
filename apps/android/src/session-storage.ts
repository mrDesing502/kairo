import { createSerial } from './serial'

/** Lo que se usa de `expo-secure-store`. */
export interface SecureValues {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

/** 500 caracteres son como mucho 1500 bytes en UTF-8: por debajo de los 2048 que admiten algunos equipos. */
const CHUNK = 500
const SLOTS = ['a', 'b'] as const

/** Sin partir un par sustituto: cada mitad por separado se perdería al guardarla. */
function split(value: string): string[] {
  const chunks: string[] = []
  let chunk = ''
  for (const char of value) {
    if (chunk.length + char.length > CHUNK) {
      chunks.push(chunk)
      chunk = ''
    }
    chunk += char
  }
  return [...chunks, chunk]
}

/**
 * Guarda valores largos en trozos. Hay dos huecos: se escribe entero en el libre y después se cambia el
 * índice, así que un corte deja el valor de antes o el nuevo, nunca una mezcla.
 */
export function createChunkedStorage(secure: SecureValues) {
  const serial = createSerial()

  async function manifest(key: string): Promise<{ slot: 'a' | 'b'; count: number } | null> {
    const match = /^([ab]):(\d+)$/.exec((await secure.getItemAsync(key)) ?? '')
    return match ? { slot: match[1] as 'a' | 'b', count: Number(match[2]) } : null
  }

  /** Los trozos se escriben de menor a mayor y se borran al revés: nunca quedan huecos que esconder restos. */
  async function wipe(key: string, slot: string) {
    let count = 0
    while ((await secure.getItemAsync(`${key}.${slot}.${count}`)) !== null) count += 1
    while (count > 0) await secure.deleteItemAsync(`${key}.${slot}.${(count -= 1)}`)
  }

  return {
    getItem: (key: string): Promise<string | null> =>
      serial(async () => {
        const index = await manifest(key)
        if (!index) return null
        let value = ''
        for (let part = 0; part < index.count; part += 1) {
          const chunk = await secure.getItemAsync(`${key}.${index.slot}.${part}`)
          if (chunk === null) return null
          value += chunk
        }
        return value
      }),
    setItem: (key: string, value: string): Promise<void> =>
      serial(async () => {
        const old = (await manifest(key))?.slot
        const slot = old === 'a' ? 'b' : 'a'
        await wipe(key, slot)
        const chunks = split(value)
        for (const [part, chunk] of chunks.entries()) await secure.setItemAsync(`${key}.${slot}.${part}`, chunk)
        await secure.setItemAsync(key, `${slot}:${chunks.length}`)
        if (old) await wipe(key, old)
      }),
    removeItem: (key: string): Promise<void> =>
      serial(async () => {
        await secure.deleteItemAsync(key)
        for (const slot of SLOTS) await wipe(key, slot)
      }),
  }
}
