import { describe, expect, it } from 'vitest'
import { approvalSchema, createOrder, orderSchema, payloadHash } from './order.js'

// core no usa Node: el sha256 llega de fuera. Aquí basta con ver qué texto recibe.
const sha256 = (text: string) => `sha256(${text})`
const ids = { id: '10000000-0000-4000-8000-000000000001', createdAt: '2026-12-27T16:00:00.000Z' }

describe('createOrder', () => {
  it('recorta el pedido y pone las capacidades según el tipo', () => {
    expect(createOrder({ type: 'trabajo', request: '  arregla el fallo  ' }, ids)).toEqual({
      ...ids, type: 'trabajo', request: 'arregla el fallo', project: null, needs: ['claude'],
    })
    expect(createOrder({ type: 'correo', request: 'escribe a Ana', project: 'kairo' }, ids)).toMatchObject({
      project: 'kairo', needs: ['claude', 'n8n'],
    })
    expect(createOrder({ type: 'trabajo', request: 'x', needs: ['vault'] }, ids).needs).toEqual(['vault'])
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
