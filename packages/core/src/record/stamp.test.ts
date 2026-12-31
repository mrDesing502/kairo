import { describe, expect, it } from 'vitest'
import { compareStamps, createClock, stampSchema } from './stamp.js'

const at = (ms: number, counter: number, device: string) =>
  `${String(ms).padStart(15, '0')}-${String(counter).padStart(6, '0')}-${device}`

describe('formato del sello', () => {
  it('tiene 15 dígitos de milisegundos, 6 de contador y el equipo', () => {
    expect(createClock('pc', () => 1000).tick()).toBe(at(1000, 0, 'pc'))
  })

  it.each(['', 'x', at(1, 0, ''), at(1, 0, 'ñ'), at(1, 0, 'a b'), `${at(1, 0, 'pc')}\n`, '1-0-pc'])('rechaza %j', (bad) => {
    expect(stampSchema.safeParse(bad).success).toBe(false)
  })

  it('acepta equipos con guiones, como un UUID', () => {
    expect(stampSchema.safeParse(at(1, 0, '3f2a-9c1b_x')).success).toBe(true)
  })

  it('se compara por código de carácter, como collate "C"', () => {
    // localeCompare pondría "a" antes que "B"; el orden por código hace lo contrario.
    expect(compareStamps(at(1, 0, 'B'), at(1, 0, 'a'))).toBe(-1)
    expect(compareStamps(at(2, 0, 'a'), at(1, 999999, 'z'))).toBe(1)
    expect(compareStamps(at(1, 0, 'a'), at(1, 0, 'a'))).toBe(0)
  })
})

describe('reloj', () => {
  it('crece aunque now() retroceda o se quede quieto', () => {
    let now = 5000
    const clock = createClock('pc', () => now)
    const a = clock.tick()
    const b = clock.tick()
    now = 1000
    const c = clock.tick()
    expect(compareStamps(b, a)).toBe(1)
    expect(compareStamps(c, b)).toBe(1)
  })

  it('sigue creciendo al reiniciar desde last', () => {
    const first = createClock('pc', () => 5000)
    first.tick()
    const last = first.tick()
    const restarted = createClock('pc', () => 1000, first.last())
    expect(first.last()).toBe(last)
    expect(compareStamps(restarted.tick(), last)).toBe(1)
  })

  it('con una hora de atraso, tras observe supera al sello remoto', () => {
    const now = 10_000_000
    const remote = createClock('telefono', () => now).tick()
    const slow = createClock('pc', () => now - 3_600_000)
    slow.observe(remote)
    expect(compareStamps(slow.tick(), remote)).toBe(1)
  })

  it('recuerda lo observado después de reiniciar', () => {
    const remote = at(9000, 4, 'mac')
    const clock = createClock('pc', () => 1000)
    clock.observe(remote)
    expect(compareStamps(createClock('pc', () => 1000, clock.last()).tick(), remote)).toBe(1)
  })

  it('observar un sello viejo no lo atrasa', () => {
    const clock = createClock('pc', () => 5000)
    const mine = clock.tick()
    clock.observe(at(1, 0, 'mac'))
    expect(compareStamps(clock.tick(), mine)).toBe(1)
  })

  it('al pasar de 999999 el contador avanza un milisegundo y vuelve a cero', () => {
    const clock = createClock('pc', () => 1000, at(5000, 999999, 'pc'))
    expect(clock.tick()).toBe(at(5001, 0, 'pc'))
    expect(clock.tick()).toBe(at(5001, 1, 'pc'))
  })

  it('falla en vez de emitir un sello fuera de formato', () => {
    const clock = createClock('pc', () => 0, at(999_999_999_999_999, 999999, 'pc'))
    expect(() => clock.tick()).toThrow()
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1e15])('rechaza now() = %s', (value) => {
    expect(() => createClock('pc', () => value).tick()).toThrow()
  })

  it('descarta las fracciones de milisegundo', () => {
    expect(createClock('pc', () => 1000.9).tick()).toBe(at(1000, 0, 'pc'))
  })

  it.each(['', 'sin-formato', at(1, 0, 'é')])('observe rechaza el sello inválido %j sin moverse', (bad) => {
    const clock = createClock('pc', () => 1000)
    const before = clock.last()
    expect(() => clock.observe(bad)).toThrow()
    expect(clock.last()).toBe(before)
  })

  it('rechaza un last o un equipo inválidos', () => {
    expect(() => createClock('pc', () => 0, 'basura')).toThrow()
    expect(() => createClock('', () => 0)).toThrow()
    expect(() => createClock('mi equipo', () => 0)).toThrow()
  })
})

describe('sellos adelantados', () => {
  const DAY = 86_400_000

  it('no observa un sello a más de 24 h, y sigue dando sellos', () => {
    const clock = createClock('pc', () => 1000)
    clock.observe(at(999_999_999_999_999, 999999, 'x'))
    expect(clock.tick()).toBe(at(1000, 0, 'pc'))
    clock.observe(at(1000 + DAY, 0, 'mac'))
    expect(clock.tick()).toBe(at(1000 + DAY, 1, 'pc'))
  })

  it('rewind vuelve a la hora actual solo si el reloj quedó a más de 24 h', () => {
    let now = 10 * DAY
    const clock = createClock('pc', () => now)
    clock.tick()
    now -= DAY
    clock.rewind()
    expect(clock.last()).toBe(at(10 * DAY, 0, 'pc'))
    now -= 1
    clock.rewind()
    expect(clock.tick()).toBe(at(now, 1, 'pc'))
  })
})
