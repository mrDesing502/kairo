import { describe, expect, it } from 'vitest'
import { readEnv } from './env.js'
import { dataDir } from './paths.js'
import { createMemorySecretStore } from './secrets.js'

const URL = 'https://abc.supabase.co'
const KEY = 'sb_publishable_abc'
const jwt = (role: string) => `x.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.y`

describe('readEnv', () => {
  it('sin variables funciona solo en local', () => {
    expect(readEnv({})).toEqual({ supabase: null, n8n: null, openboard: null })
    expect(readEnv({ SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: ' ' })).toEqual({ supabase: null, n8n: null, openboard: null })
  })

  it('lee la URL y la clave pública', () => {
    expect(readEnv({ SUPABASE_URL: URL, SUPABASE_PUBLISHABLE_KEY: KEY })).toEqual({ supabase: { url: URL, key: KEY }, n8n: null, openboard: null })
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

describe('readEnv · n8n', () => {
  it('lee la dirección de este equipo y el token', () => {
    expect(readEnv({ N8N_BASE_URL: 'http://127.0.0.1:5678/', N8N_TOKEN: 'abc' }).n8n).toEqual({
      baseUrl: 'http://127.0.0.1:5678',
      token: 'abc',
    })
  })

  it.each([
    ['solo la dirección', { N8N_BASE_URL: 'http://127.0.0.1:5678' }],
    ['solo el token', { N8N_TOKEN: 'secreto-n8n' }],
    ['otro equipo', { N8N_BASE_URL: 'https://n8n.example.com', N8N_TOKEN: 'secreto-n8n' }],
    ['red local', { N8N_BASE_URL: 'http://192.168.1.10:5678', N8N_TOKEN: 'secreto-n8n' }],
    ['token con espacios', { N8N_BASE_URL: 'http://127.0.0.1:5678', N8N_TOKEN: 'secreto n8n' }],
  ])('rechaza %s sin repetir el token', (_name, env) => {
    expect(() => readEnv(env)).toThrowError(expect.objectContaining({ message: expect.not.stringContaining('secreto') }))
  })
})

describe('readEnv · OpenBoard', () => {
  it.each([
    ['win32', 'C:\\Apps\\OpenBoard\\openboard.exe'],
    ['darwin', '/Users/a/.local/bin/openboard'],
  ] as const)('lee la ruta absoluta en %s', (platform, path) => {
    expect(readEnv({ OPENBOARD_BIN: path }, platform).openboard).toBe(path)
  })

  it.each([
    ['win32', 'openboard.exe'],
    ['win32', 'C:\\Apps\\openboard.cmd'],
    ['win32', '\\\\otro\\c\\openboard.exe'],
    ['darwin', 'bin/openboard'],
  ] as const)('rechaza en %s la ruta %s', (platform, path) => {
    expect(() => readEnv({ OPENBOARD_BIN: path }, platform)).toThrow('OPENBOARD_BIN')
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
