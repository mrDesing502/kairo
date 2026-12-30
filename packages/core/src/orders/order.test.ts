import { describe, expect, it } from 'vitest'
import { approvalSchema, createOrder, newOrderSchema, orderSchema, parseWorkRequest, payloadHash } from './order.js'

// core no usa Node: el sha256 llega de fuera. Aquí basta con ver qué texto recibe.
const sha256 = (text: string) => `sha256(${text})`
const ids = { id: '10000000-0000-4000-8000-000000000001', createdAt: '2026-12-27T16:00:00.000Z' }

describe('createOrder', () => {
  it('recorta el pedido y pone las capacidades según el tipo', () => {
    expect(createOrder({ type: 'trabajo', request: '  arregla el fallo  ' }, ids)).toEqual({
      ...ids, type: 'trabajo', request: 'arregla el fallo', project: null, needs: ['claude'], device: null,
    })
    expect(createOrder({ type: 'correo', request: 'escribe a Ana', project: 'kairo' }, ids)).toMatchObject({
      project: 'kairo', needs: ['claude', 'n8n'],
    })
    expect(createOrder({ type: 'trabajo', request: 'x', needs: ['vault'] }, ids).needs).toEqual(['vault'])
  })

  it('liga un trabajo al equipo que lo pide; desde el teléfono, a la Mac', () => {
    const device = (type: 'trabajo' | 'correo', from?: 'pc' | 'mac' | 'telefono', needs?: ('claude' | 'vault')[]) =>
      createOrder({ type, request: 'x', needs }, { ...ids, from }).device
    expect(device('trabajo', 'pc')).toBe('pc')
    expect(device('trabajo', 'mac')).toBe('mac')
    expect(device('trabajo', 'telefono')).toBe('mac')
    expect(device('trabajo')).toBeNull()
    expect(device('correo', 'pc')).toBeNull()
    expect(device('correo', 'telefono')).toBeNull()
  })

  it('lo que necesita el vault se hace donde se pide, sea cual sea el tipo; desde el teléfono, en la Mac', () => {
    for (const type of ['trabajo', 'documento'] as const) {
      const device = (from?: 'pc' | 'mac' | 'telefono') =>
        createOrder({ type, request: 'x', needs: ['claude', 'vault'] }, { ...ids, from }).device
      expect(device('pc')).toBe('pc')
      expect(device('mac')).toBe('mac')
      expect(device('telefono')).toBe('mac')
      expect(device()).toBeNull()
    }
  })

  it('una orden anotada antes, sin equipo, se sigue leyendo', () => {
    const old = { ...ids, type: 'trabajo', request: 'x', project: null, needs: ['claude'] }
    expect(newOrderSchema.parse(old).device).toBeNull()
    expect(newOrderSchema.safeParse({ ...old, device: 'nevera' }).success).toBe(false)
  })

  it.each([
    ['vacío', { request: '   ' }],
    ['enorme', { request: 'x'.repeat(4001) }],
    ['con carácter nulo', { request: 'a\u0000b' }],
    ['con sustituto suelto', { request: 'a\ud800' }],
    ['de proyecto vacío', { request: 'x', project: '  ' }],
    ['con capacidad repetida', { request: 'x', needs: ['claude', 'claude'] as ('claude')[] }],
  ])('rechaza un pedido %s', (_name, input) => {
    expect(() => createOrder({ type: 'trabajo', ...input }, ids)).toThrow()
  })

  it('exige un uuid', () => {
    expect(() => createOrder({ type: 'trabajo', request: 'x' }, { ...ids, id: 'id1' })).toThrow()
  })
})

describe('payloadHash', () => {
  it('es el sha256 de la forma canónica de acción y contenido', () => {
    expect(payloadHash('correo-enviar', { b: 2, a: 1 }, sha256)).toBe(
      sha256('{"action":"correo-enviar","preview":{"a":1,"b":2}}'),
    )
  })

  it('cambia si cambia el contenido o la acción', () => {
    const base = payloadHash('a', { para: 'x' }, sha256)
    expect(payloadHash('a', { para: 'y' }, sha256)).not.toBe(base)
    expect(payloadHash('b', { para: 'x' }, sha256)).not.toBe(base)
  })
})

describe('esquemas de lectura', () => {
  it('no tocan el contenido de una aprobación', () => {
    const preview = JSON.parse('{"__proto__": {"x": 1}, "para": "a@b.c"}') as unknown
    const approval = approvalSchema.parse({
      id: ids.id, orderId: ids.id, action: 'a', preview, payloadHash: 'f'.repeat(64), status: 'pendiente',
    })
    expect(approval.preview).toBe(preview)
  })

  it('rechazan un estado desconocido', () => {
    expect(orderSchema.safeParse({ status: 'otro' }).success).toBe(false)
  })
})

describe('parseWorkRequest', () => {
  it.each<[string, ReturnType<typeof parseWorkRequest>]>([
    ['/commit arregla el saludo', { kind: 'commit', message: 'arregla el saludo' }],
    ['  /commit   -x # no es comentario  ', { kind: 'commit', message: '-x # no es comentario' }],
    ['/commit uno\n\ndos\n', { kind: 'commit', message: 'uno\n\ndos' }],
    ['/COMMIT x', { kind: 'commit', message: 'x' }],
    ['/push', { kind: 'push' }],
    ['/Push ', { kind: 'push' }],
    ['/commit', { kind: 'invalido', reason: 'sin_mensaje' }],
    ['/commit a\u0000b', { kind: 'invalido', reason: 'mensaje_no_guardable' }],
    ['/push --force', { kind: 'invalido', reason: 'push_con_texto' }],
    ['/push\nmain', { kind: 'invalido', reason: 'push_con_texto' }],
    ['haz /commit de todo', { kind: 'trabajo' }],
    ['/commitear esto', { kind: 'trabajo' }],
    ['cambia el saludo', { kind: 'trabajo' }],
    ['/ejecutarlo todo', { kind: 'trabajo' }],
    ['/ejecutar npm test', { kind: 'ejecutar', args: ['npm', 'test'] }],
    ['/EJECUTAR   node  a.js "b c" \'d "e"\' f"g h"i', { kind: 'ejecutar', args: ['node', 'a.js', 'b c', 'd "e"', 'fg hi'] }],
    ['/ejecutar x "" \'\' C:\\a\\b "\\"', { kind: 'ejecutar', args: ['x', '', '', 'C:\\a\\b', '\\'] }],
    ['/ejecutar x $HOME %PATH% * "a|b&c;d<e>f`g" \'&&\'', { kind: 'ejecutar', args: ['x', '$HOME', '%PATH%', '*', 'a|b&c;d<e>f`g', '&&'] }],
    ['/ejecutar\tx\ty', { kind: 'ejecutar', args: ['x', 'y'] }],
    ['/ejecutar', { kind: 'invalido', reason: 'sin_comando' }],
    ['/ejecutar ""', { kind: 'invalido', reason: 'sin_comando' }],
    ['/ejecutar node "a', { kind: 'invalido', reason: 'comillas_sin_cerrar' }],
    ["/ejecutar node it's", { kind: 'invalido', reason: 'comillas_sin_cerrar' }],
    ['/ejecutar a\nb', { kind: 'invalido', reason: 'salto_de_linea' }],
    ['/ejecutar a "b\rc"', { kind: 'invalido', reason: 'salto_de_linea' }],
    ['/ejecutar a\u2028b', { kind: 'invalido', reason: 'salto_de_linea' }],
    ['/ejecutar a\u0000b', { kind: 'invalido', reason: 'comando_no_guardable' }],
    ...['a | b', 'a && b', 'a; b', 'a < f', 'a >f', 'a `b`'].map(
      (command): [string, ReturnType<typeof parseWorkRequest>] => [`/ejecutar ${command}`, { kind: 'invalido', reason: 'operador_de_consola' }],
    ),
  ])('%j', (request, expected) => {
    expect(parseWorkRequest(request)).toEqual(expected)
  })
})
