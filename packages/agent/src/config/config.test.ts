import { describe, expect, it } from 'vitest'
import { readEnv } from './env.js'
import { dataDir } from './paths.js'
import { createMemorySecretStore } from './secrets.js'

const URL = 'https://abc.supabase.co'
const KEY = 'sb_publishable_abc'
const jwt = (role: string) => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.y`

describe('readEnv', () => {
  it('sin variables funciona solo en local', () => {
    expect(readEnv({})).toEqual({ supabase: null })
    expect(readEnv({ SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: ' ' })).toEqual({ supabase: null })
  })

  it('lee la URL y la clave pública', () => {
    expect(readEnv({ SUPABASE_URL: URL, SUPABASE_PUBLISHABLE_KEY: KEY })).toEqual({ supabase: { url: URL, key: KEY } })
    expect(readEnv({ SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_PUBLISHABLE_KEY: jwt('anon') }).supabase).not.toBeNull()
  })

  it.each([
    ['solo la URL', { SUPABASE_URL: URL }],
    ['solo la clave', { SUPABASE_PUBLISHABLE_KEY: KEY }],
    ['URL inválida', { SUPABASE_URL: 'hola', SUPABASE_PUBLISHABLE_KEY: KEY }],
    ['http fuera de este equipo', { SUPABASE_URL: 'http://abc.supabase.co', SUPABASE_PUBLISHABLE_KEY: KEY }],
    ['clave secreta', { SUPABASE_URL: URL, SUPABASE_PUBLISHABLE_KEY: 'sb_secret_abc' }],
    ['clave de servicio', { SUPABASE_URL: URL, SUPABASE_PUBLISHABLE_KEY: jwt('service_role') }],
  ])('rechaza %s sin repetir la clave en el error', (_name, env) => {
    expect(() => readEnv(env)).toThrow()
    try {
      readEnv(env)
    } catch (error) {
      expect(String(error)).not.toContain('sb_')
      expect(String(error)).not.toContain('eyJ')
    }
  })
})

describe('dataDir', () => {
  it('usa la carpeta de cada sistema', () => {
    expect(dataDir('win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'C:\\Users\\a')).toBe(
      'C:\\Users\\a\\AppData\\Local\\Kairo',
    )
    expect(dataDir('win32', {}, 'C:\\Users\\a')).toBe('C:\\Users\\a\\AppData\\Local\\Kairo')
    expect(dataDir('darwin', {}, '/Users/a')).toBe('/Users/a/Library/Application Support/Kairo')
    expect(dataDir('linux', {}, '/home/a')).toBe('/home/a/.local/share/Kairo')
  })
})

describe('createMemorySecretStore', () => {
  it('guarda, lee y borra', async () => {
    const secrets = createMemorySecretStore()
    expect(await secrets.get('a')).toBeNull()
    await secrets.set('a', '1')
    expect(await secrets.get('a')).toBe('1')
    await secrets.delete('a')
    expect(await secrets.get('a')).toBeNull()
  })
})
