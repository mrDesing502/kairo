import { describe, expect, it } from 'vitest'
import { readConfig } from './config'

const jwt = (role: string) => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.y`

describe('configuración', () => {
  it('acepta la URL y la clave publicable', () => {
    for (const key of ['sb_publishable_abc', jwt('anon')]) {
      expect(readConfig({ url: ' https://a.supabase.co ', key })).toEqual({
        ok: true,
        url: 'https://a.supabase.co',
        key,
      })
    }
  })

  it('dice qué falta, por su nombre', () => {
    const result = readConfig({ url: undefined, key: '' })
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('EXPO_PUBLIC_SUPABASE_URL') })
    expect(result).toMatchObject({ message: expect.stringContaining('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY') })
    expect(readConfig({ url: 'nada', key: 'k' }).ok).toBe(false)
  })

  it('rechaza la clave de servicio', () => {
    for (const key of ['sb_secret_abc', jwt('service_role')]) {
      expect(readConfig({ url: 'https://a.supabase.co', key })).toMatchObject({
        ok: false,
        message: expect.stringContaining('servicio'),
      })
    }
  })
})
