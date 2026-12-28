import { Buffer } from 'node:buffer'
import { readdirSync, readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const dir = new URL('../infra/n8n/workflows/', import.meta.url)
const flows = readdirSync(dir).map((file) => ({ file, text: readFileSync(new URL(file, dir), 'utf8') }))
const NAMES = [
  'calendario-leer',
  'correo-borrador',
  'correo-enviar',
  'correos-nuevos',
  'documento-crear',
  'evento-crear',
  'evento-invitar',
]

describe('flujos de n8n', () => {
  it('hay un archivo por flujo', () => {
    expect(flows.map((flow) => flow.file)).toEqual(NAMES.map((name) => `${name}.json`))
  })

  it.each(flows)('$file exige el token en cada webhook', ({ file, text }) => {
    const { nodes } = JSON.parse(text)
    const hooks = nodes.filter((node) => /webhook|trigger/i.test(node.type) && !node.type.endsWith('respondToWebhook'))
    expect(hooks).toHaveLength(1)
    expect(hooks[0].parameters).toMatchObject({ httpMethod: 'POST', authentication: 'headerAuth' })
    expect(hooks[0].parameters.path).toBe(file.replace('.json', ''))
    expect(hooks[0].credentials.httpHeaderAuth.id).toBe('kairoToken000001')
  })

  it.each(flows)('$file no guarda secretos ni ejecuciones', ({ text }) => {
    expect(text).not.toMatch(/ya29\.|GOCSPX|client_?secret|apps\.googleusercontent|Bearer |-----BEGIN|[0-9a-f]{40}/i)
    const flow = JSON.parse(text)
    for (const node of flow.nodes) {
      for (const reference of Object.values(node.credentials ?? {})) {
        expect(Object.keys(reference).sort()).toEqual(['id', 'name'])
      }
    }
    expect(flow.settings).toMatchObject({ saveDataErrorExecution: 'none', saveDataSuccessExecution: 'none' })
    expect(flow.pinData ?? {}).toEqual({})
  })
})

// El clasificador vive dentro de los flujos: se ejecuta tal cual con los mensajes reales de n8n 2.50.
describe('errores de Google en los flujos', () => {
  const classifiers = flows.flatMap(({ file, text }) =>
    JSON.parse(text)
      .nodes.map((node) => node.parameters.jsCode)
      .filter((code) => code?.includes('const fallo ='))
      .map((code) => ({ file, fallo: new Function(code.slice(0, code.indexOf('const mal =')) + 'return fallo')() })),
  )

  it.each([
    'Unable to sign without access token',
    'OAuth credentials not connected',
    'The credential "Google de Kairo" needs to be reconnected.',
    'Client authentication failed (e.g., unknown client, no client authentication included)',
    'The provided authorization grant (e.g., authorization code) or refresh token is invalid',
  ])('«%s» es acceso vencido y seguro de no haber salido', (message) => {
    for (const { file, fallo } of classifiers) {
      expect(fallo({ error: { message } }), file).toEqual({ vencido: true, seguro: true })
    }
  })

  it('un corte o un fallo del servidor quedan en duda', () => {
    expect(classifiers.length).toBeGreaterThanOrEqual(7)
    for (const { file, fallo } of classifiers) {
      expect(fallo({ error: { message: 'socket hang up' } }), file).toEqual({ vencido: false, seguro: false })
      expect(fallo({ statusCode: 500 }), file).toEqual({ vencido: false, seguro: false })
      expect(fallo({ statusCode: 200 }), file).toBeNull()
    }
  })
})

const jsCode = (flow, name) =>
  JSON.parse(flows.find((f) => f.file === `${flow}.json`).text).nodes.find((node) => node.name === name).parameters.jsCode

/** Ejecuta el código real de un nodo con entradas simuladas. */
function runNode(flow, name, items, nodes = {}, timeout = 1000) {
  const context = {
    Buffer,
    $input: { first: () => items[0], all: () => items },
    $: (other) => ({ first: () => ({ json: nodes[other] }) }),
  }
  return runInNewContext(`(() => { ${jsCode(flow, name)} })()`, context, { timeout })[0].json
}

const APPROVAL = { approvalId: '11111111-1111-4111-8111-111111111111', payloadHash: 'a'.repeat(64) }
const SENDS = [
  ['correo-enviar', { to: ['a@b.co'], subject: 's', text: 't' }],
  ['evento-invitar', { title: 't', startsAt: '2027-01-05T15:00:00Z', endsAt: '2027-01-05T16:00:00Z', guests: ['a@b.co'] }],
]

describe.each(SENDS)('%s no sale tarde', (flow, input) => {
  const prepare = (expiresAt) => runNode(flow, 'Preparar', [{ json: { body: { ...input, ...APPROVAL, expiresAt } } }])
  const decide = (expiresAt, row = {}) => runNode(flow, 'Decidir', [{ json: row }], { Preparar: { ...APPROVAL, expiresAt } })
  const row = (estado, resultado = '') => ({ approval_id: APPROVAL.approvalId, payload_hash: APPROVAL.payloadHash, estado, resultado })

  it('exige una caducidad entera y cercana, y la pasa', () => {
    const soon = Date.now() + 8_000
    expect(prepare(soon).expiresAt).toBe(soon)
    expect(prepare(undefined).error.code).toBe('datos_invalidos')
    expect(prepare(String(soon)).error.code).toBe('datos_invalidos')
    expect(prepare(soon + 0.5).error.code).toBe('datos_invalidos')
    expect(prepare(Date.now() + 61_000).error.code).toBe('envio_caducado')
  })

  it('si venció no envía ni deja la fila en «iniciado»', () => {
    expect(decide(Date.now() + 8_000)).toEqual({ enviar: true })
    for (const before of [{}, row('rechazado')]) {
      const late = decide(Date.now() - 1, before)
      expect(late.error.code).toBe('envio_caducado')
      expect(late.enviar).toBeUndefined()
    }
  })

  it('un envío ya hecho se devuelve aunque haya vencido', () => {
    expect(decide(0, row('enviado', '{"id":"m"}'))).toEqual({ ok: true, data: { id: 'm' } })
    expect(decide(0, row('iniciado')).error.code).toBe('envio_incierto')
  })

  it('vuelve a mirar la hora justo antes de enviar', () => {
    const { connections, nodes } = JSON.parse(flows.find((f) => f.file === `${flow}.json`).text)
    const next = (name, output = 0) => connections[name].main[output][0].node
    expect(next('Anotar inicio')).toBe('¿A tiempo?')
    expect(next('¿A tiempo?')).toBe('Enviar')
    expect(next('¿A tiempo?', 1)).toBe('Anular')
    expect(nodes.find((n) => n.name === 'Anular').parameters.columns.value.estado).toBe('rechazado')
  })
})

describe('un correo malicioso no bloquea correos-nuevos', () => {
  const read = (mimeType, text) =>
    runNode('correos-nuevos', 'Resultado', [
      {
        json: {
          statusCode: 200,
          body: { id: 'm', internalDate: '0', payload: { mimeType, body: { data: Buffer.from(text).toString('base64url') } } },
        },
      },
    ])
  const big = (piece) => piece.repeat(Math.ceil(1_000_000 / piece.length))

  it.each(['<style ', '<script>', '<', '<br ', '\u00a0', ' \n', '&amp', '</p'])('~1 MB de «%s» tarda menos de 1 s', (piece) => {
    for (const mimeType of ['text/html', 'text/plain']) {
      expect(read(mimeType, big(piece)).data[0].text.length).toBeLessThanOrEqual(2000)
    }
  })

  it('sigue limpiando un correo normal', () => {
    const html = '<head><title>x</title></head><style>p{}</style><p>Hola <b>Ana</b></p>\u00a0\n\n  <div>Chao</div><script>mal('
    expect(read('text/html', html).data[0].text).toBe('Hola Ana\nChao')
  })
})

describe('el acceso vencido solo se reconoce por el mensaje', () => {
  it.each(flows)('$file no mira el cuerpo de la petición', ({ file, text }) => {
    const copies = JSON.parse(text)
      .nodes.map((node) => node.parameters.jsCode)
      .filter((code) => code?.includes('const fallo ='))
    expect(copies.length, file).toBeGreaterThan(0)
    for (const code of copies) {
      const fallo = new Function(code.slice(0, code.indexOf('const mal =')) + 'return fallo')()
      expect(fallo({ error: { message: 'socket hang up', options: { data: 'not connected' } } })).toEqual({
        vencido: false,
        seguro: false,
      })
    }
  })
})

describe('docker-compose', () => {
  it('purga también lo que dejó un apagón', () => {
    const compose = readFileSync(new URL('../infra/n8n/docker-compose.yml', import.meta.url), 'utf8')
    expect(compose).toContain("EXECUTIONS_DATA_PRUNE: 'true'")
    expect(compose).toContain("EXECUTIONS_DATA_MAX_AGE: '1'")
  })
})
