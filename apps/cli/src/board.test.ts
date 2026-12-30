import { OpenboardError, type PassResult } from '@kairo/agent'
import { describe, expect, it, vi } from 'vitest'
import { createBoardControl } from './board.js'

const DONE: PassResult = { changed: false, failed: 0 }
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('control del tablero', () => {
  it('no lanza dos pasadas a la vez, y al salir espera la que está en curso', async () => {
    let finish: (result: PassResult) => void = () => {}
    const pass = vi.fn(() => new Promise<PassResult>((resolve) => (finish = resolve)))
    const board = createBoardControl(pass)
    board.tick()
    board.tick()
    await settle()
    expect(pass).toHaveBeenCalledTimes(1)

    let stopped = false
    const stopping = board.stop().then(() => (stopped = true))
    await settle()
    expect(stopped).toBe(false)
    finish(DONE)
    await stopping
    board.tick()
    expect(pass).toHaveBeenCalledTimes(1)
  })

  it('sincroniza antes, y después solo si la pasada cambió Kairo', async () => {
    const log: string[] = []
    let changed = false
    const board = createBoardControl(async () => {
      log.push('pasada')
      return { changed, failed: 0 }
    })
    const cloud = { before: async () => void log.push('antes'), after: () => void log.push('después') }
    board.tick(cloud)
    await settle()
    changed = true
    board.tick(cloud)
    await settle()
    expect(log).toEqual(['antes', 'pasada', 'antes', 'pasada', 'después'])
  })

  it('un fallo de la nube no impide la pasada', async () => {
    const pass = vi.fn(async () => DONE)
    const board = createBoardControl(pass)
    board.tick({ before: () => Promise.reject(new Error('sin red')), after: () => {} })
    await settle()
    expect(pass).toHaveBeenCalledTimes(1)
    expect(board.status()).toBe('Tablero: al día.')
  })

  it('avisa una vez por tipo de fallo y otra al recuperarse', async () => {
    const closed = new OpenboardError('sin_tablero', 'No hay tablero.')
    const slow = new OpenboardError('sin_respuesta', 'No respondió.')
    const replies: (Error | PassResult)[] = [closed, closed, slow, new Error('título privado'), DONE, DONE]
    const board = createBoardControl(async () => {
      const reply = replies.shift() ?? DONE
      if (reply instanceof Error) throw reply
      return reply
    })
    const seen: string[] = []
    for (let n = 0; n < 6; n += 1) {
      board.tick()
      await settle()
      seen.push(...board.notices())
    }
    expect(seen).toEqual([
      'Tablero: No hay tablero.',
      'Tablero: No respondió.',
      'Tablero: No pude actualizar el tablero.',
      'Tablero: vuelve a funcionar.',
    ])
  })

  it('cuenta lo que quedó sin copiar', async () => {
    const board = createBoardControl(async () => ({ changed: false, failed: 2 }))
    board.tick()
    await settle()
    expect(board.status()).toContain('2 elementos sin copiar')
  })

  it('sin OpenBoard instalado avisa una vez y no sincroniza', async () => {
    const board = createBoardControl(null)
    const before = vi.fn(async () => {})
    board.tick({ before, after: () => {} })
    expect(board.notices()).toEqual([expect.stringContaining('No encontré OpenBoard')])
    board.tick()
    expect(board.notices()).toEqual([])
    expect(before).not.toHaveBeenCalled()
    await board.stop()
  })
})
