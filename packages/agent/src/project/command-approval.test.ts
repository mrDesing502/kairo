import { payloadHash, type Approval, type Order } from '@kairo/core'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createProjectWork } from '../claude/work.js'
import type { HistoryEntry } from '../store/history.js'
import type { Job, Outcome } from '../worker/worker.js'
import { commandProof, deriveCommandKey, rememberYes, removeCommandKey, saveCommandKey } from './command-approval.js'
import { rememberRequest } from './requests.js'

vi.setConfig({ testTimeout: 60_000 })

const ORDER = '11111111-1111-4111-8111-111111111111'
const PHRASE = 'una frase larga y mía ñ'

let base: string
let project: string
let values: Map<string, string>
let history: HistoryEntry[]
let key: Buffer

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
const local = { get: async (name: string) => values.get(name) ?? null, set: async (name: string, value: string) => void values.set(name, value) }

beforeAll(async () => {
  key = await deriveCommandKey(PHRASE)
})

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-clave-')))
  project = join(base, 'proyectos', 'juguete')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'a.js'), "require('node:fs').writeFileSync('corrio', 'x')\n")
  values = new Map([['carpetas', JSON.stringify([join(base, 'proyectos')])]])
  history = []
})
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }))

const ran = () => existsSync(join(project, 'corrio'))

async function attempt(approvals: Approval[]) {
  const asked: { preview: unknown }[] = []
  const used: string[] = []
  const signal = new AbortController().signal
  const job: Job = {
    order: { id: ORDER, type: 'trabajo', request: '/ejecutar node a.js', project: 'juguete', device: 'mac' } as Order,
    approvals,
    signal,
    async requestApproval(request) {
      asked.push(structuredClone(request))
      return 'a1'
    },
    async withApproval(approval, _action, preview, effect) {
      used.push(approval.id)
      return effect(structuredClone(preview), signal)
    },
  }
  const work = createProjectWork({
    local, sha256, dataFolder: join(base, 'datos'), history: { add: (entry) => void history.push(entry) }, tempDir: base,
    run: async () => {
      throw new Error('Un comando no llama a Claude.')
    },
  })
  // Pedida en este equipo, como llega de la CLI: una sola vez.
  if (!values.has('pedidos')) await rememberRequest(local, job.order, sha256)
  return { outcome: await work.execute(job), asked, used }
}

/** Lo que este equipo propone, y la aprobación tal como la marcaría la nube. */
async function proposed() {
  const preview = (await attempt([])).asked[0]?.preview
  const hash = payloadHash('ejecutar-comando', preview, sha256)
  const approval = (id = 'a1', proof?: string | null): Approval => ({
    id, orderId: ORDER, action: 'ejecutar-comando', preview, payloadHash: hash, status: 'aprobada', proof,
  })
  const proof = (with_ = key, id = 'a1', orderId = ORDER) => commandProof(with_, { approvalId: id, orderId, hash })
  return { preview, hash, approval, proof }
}

const refused = (result: { outcome: Outcome; used: string[] }) => {
  expect(result.outcome).toMatchObject({ kind: 'terminada', status: 'fallida' })
  expect(result.used).toEqual([])
  expect(ran()).toBe(false)
  return result.outcome.kind === 'terminada' ? (result.outcome.result ?? '') : ''
}
const executed = (result: { outcome: Outcome }) => {
  expect(result.outcome).toMatchObject({ kind: 'terminada', status: 'hecha' })
  expect(ran()).toBe(true)
}

describe('/ejecutar · quién dijo «sí»', () => {
  it('un «sí» que solo está en la nube no ejecuta ni gasta la aprobación', async () => {
    const { approval } = await proposed()
    expect(refused(await attempt([approval()]))).toMatch(/en este equipo/)
    await saveCommandKey(local, PHRASE)
    expect(refused(await attempt([approval()]))).toMatch(/en este equipo/)
  })

  it('con el «sí» dado en este equipo se ejecuta', async () => {
    const { approval, hash } = await proposed()
    await rememberYes(local, { approvalId: 'a1', orderId: ORDER, hash })
    executed(await attempt([approval()]))
  })

  it.each([
    { approvalId: 'a2', orderId: ORDER },
    { approvalId: 'a1', orderId: '22222222-2222-4222-8222-222222222222' },
    { approvalId: 'a1', orderId: ORDER, hash: 'f'.repeat(64) },
  ])('un «sí» de otra cosa no vale: %j', async (other) => {
    const { approval, hash } = await proposed()
    await rememberYes(local, { hash, ...other })
    refused(await attempt([approval()]))
  })

  it('con la clave correcta desde otro equipo se ejecuta', async () => {
    await saveCommandKey(local, PHRASE)
    const { approval, proof } = await proposed()
    executed(await attempt([approval('a1', proof())]))
  })

  it('la clave se compara en NFC', async () => {
    await saveCommandKey(local, PHRASE.normalize('NFD'))
    const { approval, proof } = await proposed()
    executed(await attempt([approval('a1', proof(await deriveCommandKey(PHRASE.normalize('NFC'))))]))
  })

  it('una clave incorrecta, sin prueba o una prueba de otra aprobación u orden no valen', async () => {
    await saveCommandKey(local, PHRASE)
    const { approval, proof } = await proposed()
    const wrong = await deriveCommandKey('otra frase distinta')
    expect(refused(await attempt([approval('a1', proof(wrong))]))).toMatch(/clave/i)
    refused(await attempt([approval('a2')]))
    refused(await attempt([approval('a3', proof(key, 'a1'))]))
    refused(await attempt([approval('a4', proof(key, 'a4', '22222222-2222-4222-8222-222222222222'))]))
    refused(await attempt([approval('a5', 'no es hexadecimal')]))
  })

  it('sin clave configurada, o quitada, no hay escape', async () => {
    const { approval, proof } = await proposed()
    expect(refused(await attempt([approval('a1', proof())]))).toMatch(/no hay clave/i)
    await saveCommandKey(local, PHRASE)
    await removeCommandKey(local)
    expect(refused(await attempt([approval('a1', proof())]))).toMatch(/no hay clave/i)
  })

  it('pide al menos 12 caracteres y guarda solo la derivada', async () => {
    expect(await saveCommandKey(local, 'once letras')).toBe(false)
    expect(await saveCommandKey(local, 'ñ'.normalize('NFD').repeat(11))).toBe(false)
    expect(await saveCommandKey(local, PHRASE)).toBe(true)
    const stored = JSON.stringify([...values])
    expect(stored).not.toContain(PHRASE)
    expect(stored).toContain(key.toString('hex'))
  })

  it('tras 5 pruebas malas seguidas se bloquea hasta poner la clave aquí; sigue contando tras reiniciar', async () => {
    await saveCommandKey(local, PHRASE)
    const { approval, proof, hash } = await proposed()
    const bad = 'f'.repeat(64)
    for (let n = 1; n <= 4; n += 1) refused(await attempt([approval(`m${n}`, bad)]))
    // La misma aprobación cuenta una vez, y una sin prueba no suma.
    refused(await attempt([approval('m4', bad)]))
    refused(await attempt([approval('sin', null)]))
    // «Reinicio»: lo que cuenta está en lo guardado.
    values = new Map(values)
    executed(await attempt([approval('b1', proof(key, 'b1'))]))
    rmSync(join(project, 'corrio'))

    for (let n = 1; n <= 5; n += 1) refused(await attempt([approval(`x${n}`, bad)]))
    expect(refused(await attempt([approval('b2', proof(key, 'b2'))]))).toMatch(/bloqueada/)
    // El «sí» local sigue valiendo.
    await rememberYes(local, { approvalId: 's1', orderId: ORDER, hash })
    executed(await attempt([approval('s1')]))
    rmSync(join(project, 'corrio'))
    await saveCommandKey(local, PHRASE)
    executed(await attempt([approval('b3', proof(key, 'b3'))]))
  })

  it.each(['{', '{"clave":"x","fallos":[]}', '[]'])('con lo guardado dañado se niega: %s', async (damaged) => {
    await saveCommandKey(local, PHRASE)
    const { approval, proof } = await proposed()
    for (const name of [...values.keys()].filter((each) => each.startsWith('clave'))) values.set(name, damaged)
    expect(refused(await attempt([approval('a1', proof())]))).toMatch(/dañada/)
  })

  it('ni la clave ni su derivada salen en el resultado ni en el historial', async () => {
    await saveCommandKey(local, PHRASE)
    const { approval, proof, preview } = await proposed()
    const bad = await attempt([approval('a9', 'f'.repeat(64))])
    const good = await attempt([approval('a1', proof())])
    const shown = JSON.stringify([bad.outcome, good.outcome, history, preview])
    for (const secret of [PHRASE, key.toString('hex'), proof()]) expect(shown).not.toContain(secret)
  })
})
