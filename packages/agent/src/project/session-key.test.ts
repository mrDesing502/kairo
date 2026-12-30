import { describe, expect, it } from 'vitest'
import { commandProof, deriveCommandKey } from './command-approval.js'
import { createSessionKey, deriveSessionKey, normalizeSessionPhrase, sessionPhraseProblem, sessionProof, SESSION_WORDS, WORDS } from './session-key.js'

describe('clave de sesión', () => {
  it('la lista tiene 256 palabras distintas, cortas, en minúsculas y sin tildes ni ñ', () => {
    expect(WORDS).toHaveLength(256)
    expect(new Set(WORDS).size).toBe(256)
    for (const word of WORDS) expect(word).toMatch(/^[a-z]{3,8}$/)
  })

  it('cada arranque genera otra, de 5 palabras de la lista', () => {
    const phrases = Array.from({ length: 20 }, () => createSessionKey().phrase)
    expect(SESSION_WORDS).toBe(5)
    for (const phrase of phrases) {
      const words = phrase.split(' ')
      expect(words).toHaveLength(5)
      for (const word of words) expect(WORDS).toContain(word)
    }
    expect(new Set(phrases).size).toBe(20)
  })

  it.each([
    'faro gato hielo isla junco',
    '  Faro   GATO hielo\tisla junco  ',
    'faro-gato--hielo - isla-junco',
    'fáro gáto híelo íslá júnco',
    'faro\u2014gato hielo isla junco',
  ])('%j se normaliza', (typed) => {
    expect(normalizeSessionPhrase(typed)).toBe('faro gato hielo isla junco')
  })

  it.each(['', '   ', 'faro gato hielo isla', 'faro gato hielo isla junco sol', 'farogatohieloislajunco'])(
    '%j no son 5 palabras',
    async (typed) => {
      expect(normalizeSessionPhrase(typed)).toBeNull()
      expect(await deriveSessionKey(typed)).toBeNull()
    },
  )

  it.each(['faro gato hielo isla nube', 'una frase larga y mía', 'faro gato hielo isla juncos'])(
    '%j son 5 palabras, pero no todas de la lista',
    async (typed) => {
      expect(sessionPhraseProblem(typed)).toBe('desconocida')
      expect(normalizeSessionPhrase(typed)).toBeNull()
      expect(await deriveSessionKey(typed)).toBeNull()
    },
  )

  it('distingue la cantidad de una palabra ajena', () => {
    expect(sessionPhraseProblem('faro gato')).toBe('cantidad')
    expect(sessionPhraseProblem('faro gato hielo isla junco')).toBeNull()
  })

  it('su prueba no sirve como la de un comando, ni con la misma frase', { timeout: 60_000 }, async () => {
    const approval = { approvalId: 'a1', orderId: 'o1', hash: 'a'.repeat(64) }
    const phrase = 'faro gato hielo isla junco'
    const session = await deriveSessionKey(phrase)
    const command = await deriveCommandKey(phrase)
    if (!session) throw new Error('Falta')
    expect(session.equals(command)).toBe(false)
    // Ni siquiera con la misma clave derivada: el dominio es otro.
    expect(sessionProof(command, approval)).not.toBe(commandProof(command, approval))
  })
})
