import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createOpenboardClient, findOpenboard, OpenboardError, runProcess, type Ran, type Run } from './client.js'
import type { Agreed } from './schemas.js'

const PROGRAM = join(tmpdir(), 'openboard')
const CARD = {
  id: 'BAN-1', title: 'Pagar', notes: '', status: 'todo', lane: 'To Do', priority: 'none', due: null,
  project: 'Banco', created_at: 1, completed_at: null, type: 'task', labels: [], campo_nuevo: true,
}
const LISTED = { id: 'BAN-1', title: 'Pagar', status: 'todo', lane: 'To Do', priority: 'low', due: '2027-01-05' }
const LINK = { id: 'BAN-1', connector: 'kairo', outside_id: 'k1', agreed: { v: 1 }, updated_at: 2, url: '' }
const PROJECT = { key: 'BAN', name: 'Banco', lanes: [{ name: 'To Do', status: 'todo' }], open_tasks: 0, done_tasks: 0 }
const STATE = { connector: 'kairo', position: 7, values: {} }
const NEW = { project: 'BAN', title: 'Pagar', notes: '', status: 'todo', priority: 'none', outsideId: 'k1', agreed: { v: 1 } } as const

const ran = (stdout: unknown, extra: Partial<Ran> = {}): Ran => ({
  end: 'fin', code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '', ...extra,
})
const failed = (stderr: string) => ran('', { code: 1, stderr })
const batched = (...answers: unknown[]) => ran({ calls: answers.length, answers })

function fake(...replies: Ran[]) {
  const run = vi.fn<Run>(async () => replies.shift() ?? ran(''))
  const api = createOpenboardClient({ program: PROGRAM, run })
  /** Las llamadas del lote número `n`. */
  const calls = (n = 0): { tool: string; args: Record<string, unknown> }[] =>
    String(run.mock.calls[n]?.[2].input).trim().split('\n').map((line) => JSON.parse(line))
  return { run, api, calls }
}

async function errorOf(promise: Promise<unknown>): Promise<OpenboardError> {
  const error = await promise.then(() => null, (reason: unknown) => reason)
  if (!(error instanceof OpenboardError)) throw new Error('se esperaba un OpenboardError')
  expect(`${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`).not.toContain('privado')
  return error
}

describe('createOpenboardClient · lecturas', () => {
  it('comprueba el soporte con connector-state, sin preguntar la versión', async () => {
    const { run, api } = fake(ran(STATE))
    await expect(api.check()).resolves.toBeUndefined()
    expect(run).toHaveBeenCalledWith(PROGRAM, ['connector-state', 'kairo'], expect.objectContaining({ timeoutMs: 15_000 }))
  })

  it('lee proyectos y tolera campos nuevos', async () => {
    const { run, api } = fake(ran([{ ...PROJECT, color: 'teal', repository: null }]))
    await expect(api.projects()).resolves.toEqual([PROJECT])
    expect(run.mock.calls[0]?.[1]).toEqual(['projects'])
  })

  it('lee las tareas de un proyecto, con las hechas, activas o archivadas', async () => {
    const { api, calls } = fake(batched([LISTED]), batched([]))
    await expect(api.tasks('BAN')).resolves.toEqual([{ ...LISTED, has_notes: false, archived: false }])
    await api.tasks('BAN', { archived: true })
    expect(calls(0)).toEqual([{ tool: 'list_tasks', args: { project: 'BAN', include_done: true, archived: false } }])
    expect(calls(1)[0]?.args.archived).toBe(true)
  })

  it('lee varias tarjetas en un solo lote y en orden', async () => {
    const { run, api, calls } = fake(batched(CARD, { ...CARD, id: 'BAN-2', archived: true }))
    const cards = await api.getTasks(['BAN-1', 'BAN-2'])
    expect(cards.map((card) => [card.id, card.archived])).toEqual([['BAN-1', false], ['BAN-2', true]])
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[1]).toEqual(['batch'])
    expect(calls()).toEqual([{ tool: 'get_task', args: { id: 'BAN-1' } }, { tool: 'get_task', args: { id: 'BAN-2' } }])
  })

  it('sin ids no lanza nada', async () => {
    const { run, api } = fake()
    await expect(api.getTasks([])).resolves.toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  it('lee las conexiones y la posición guardada', async () => {
    const { api, calls } = fake(batched([LINK]), ran(STATE))
    await expect(api.connections()).resolves.toEqual([LINK])
    await expect(api.position()).resolves.toBe(7)
    expect(calls()).toEqual([{ tool: 'list_connections', args: { connector: 'kairo' } }])
  })

  it('lee los cambios, uno por línea, desde la posición guardada o desde otra', async () => {
    const change = { seq: 8, at: 1, actor: 'cli', entity: 'task', entity_id: 'u', op: 'set', field: 'title', old: 'a', new: 'b' }
    const { run, api } = fake(ran(`${JSON.stringify({ ...change, device: 'd' })}\n${JSON.stringify({ ...change, seq: 9 })}\n`), ran(''))
    await expect(api.changes()).resolves.toEqual([change, { ...change, seq: 9 }])
    await expect(api.changes(9)).resolves.toEqual([])
    expect(run.mock.calls.map((call) => call[1])).toEqual([
      ['changes', '--connector', 'kairo'],
      ['changes', '--connector', 'kairo', '--since', '9'],
    ])
  })
})

describe('createOpenboardClient · escrituras', () => {
  it('crea un proyecto por la entrada estándar', async () => {
    const { run, api, calls } = fake(batched(PROJECT))
    await expect(api.createProject('Banco')).resolves.toEqual(PROJECT)
    expect(run.mock.calls[0]?.[1]).toEqual(['batch'])
    expect(calls()).toEqual([{ tool: 'create_project', args: { name: 'Banco' } }])
  })

  it('crea la tarjeta ligada en un solo lote', async () => {
    const { run, api, calls } = fake(batched(CARD, LINK, LINK))
    await expect(api.createLinked(NEW)).resolves.toMatchObject({ id: 'BAN-1', archived: false })
    expect(run).toHaveBeenCalledTimes(1)
    expect(calls()).toEqual([
      { tool: 'create_task', args: { project: 'BAN', title: 'Pagar', notes: '', status: 'todo', priority: 'none', due: '' } },
      { tool: 'connect_task', args: { id: '$1.id', connector: 'kairo', outside_id: 'k1' } },
      { tool: 'set_connection_state', args: { id: '$1.id', connector: 'kairo', agreed: '{"v":1}' } },
    ])
  })

  it('edita, y apunta lo acordado solo si se da', async () => {
    const { api, calls } = fake(batched(CARD), batched(CARD, LINK))
    await api.update('BAN-1', { due: null })
    await api.update('BAN-1', { status: 'done' }, { v: 2 })
    expect(calls(0)).toEqual([{ tool: 'update_task', args: { id: 'BAN-1', due: '' } }])
    expect(calls(1)).toEqual([
      { tool: 'update_task', args: { id: 'BAN-1', status: 'done' } },
      { tool: 'set_connection_state', args: { id: 'BAN-1', connector: 'kairo', agreed: '{"v":2}' } },
    ])
  })

  it('archiva y restaura', async () => {
    const { api, calls } = fake(batched({ ...CARD, archived: true }), batched(CARD, LINK))
    await expect(api.archive('BAN-1')).resolves.toMatchObject({ archived: true })
    await expect(api.restore('BAN-1', { v: 3 })).resolves.toMatchObject({ archived: false })
    expect(calls(0).map((call) => call.tool)).toEqual(['archive_task'])
    expect(calls(1).map((call) => call.tool)).toEqual(['restore_task', 'set_connection_state'])
  })

  it('suelta el enlace colgado en el mismo lote en que crea la tarjeta', async () => {
    const { api, calls } = fake(batched({ id: 'BAN-9', connector: 'kairo', disconnected: 'BAN-9' }, CARD, LINK, LINK))
    await expect(api.createLinked(NEW, 'BAN-9')).resolves.toMatchObject({ id: 'BAN-1' })
    expect(calls().map((call) => [call.tool, call.args.id])).toEqual([
      ['disconnect_task', 'BAN-9'],
      ['create_task', undefined],
      ['connect_task', '$2.id'],
      ['set_connection_state', '$2.id'],
    ])
  })

  it('cambia una tarjeta y lo acordado en un solo lote, en orden', async () => {
    const { run, api, calls } = fake(batched(CARD, CARD, CARD, LINK), batched(LINK))
    await api.write('BAN-1', { restore: true, patch: { status: 'todo', title: '$1.x' }, archive: true }, { v: 1 })
    await api.write('BAN-1', { archive: false }, { v: 1 })
    expect(run).toHaveBeenCalledTimes(2)
    expect(calls(0).map((call) => call.tool)).toEqual([
      'restore_task', 'update_task', 'archive_task', 'set_connection_state',
    ])
    expect(calls(0)[1]?.args).toEqual({ id: 'BAN-1', status: 'todo', title: ' $1.x' })
    expect(calls(1).map((call) => call.tool)).toEqual(['set_connection_state'])
  })

  it('lee el historial completo, con lo escrito por Kairo', async () => {
    const change = { seq: 1, at: 1, actor: 'kairo', entity: 'task', entity_id: 'u', op: 'create' }
    const { run, api } = fake(ran(`${JSON.stringify(change)}\n`))
    await expect(api.history()).resolves.toEqual([change])
    expect(run.mock.calls[0]?.[1]).toEqual(['changes', '--since', '0'])
  })

  it('liga una tarjeta existente y cambia lo acordado', async () => {
    const { api, calls } = fake(batched(LINK, LINK), batched(LINK))
    await expect(api.link('BAN-1', 'k1', { v: 1 })).resolves.toEqual(LINK)
    await expect(api.setAgreed('BAN-1', { v: 1 })).resolves.toEqual(LINK)
    expect(calls(0).map((call) => call.tool)).toEqual(['connect_task', 'set_connection_state'])
    expect(calls(1).map((call) => call.tool)).toEqual(['set_connection_state'])
  })

  it('guarda la posición', async () => {
    const { api, calls } = fake(batched(STATE))
    await api.savePosition(12)
    expect(calls()).toEqual([{ tool: 'connector_state', args: { connector: 'kairo', position: 12 } }])
  })

  it('protege de «$N.» el texto de fuera, y no sus propias referencias', async () => {
    const { api, calls } = fake(batched({ ...CARD, title: '$5.00 pagar', notes: ' $1.id' }, LINK, LINK), batched(PROJECT))
    const card = await api.createLinked({ ...NEW, title: '$5.00 pagar', notes: '$1.id' })
    await api.createProject('$2.x')
    expect(calls(0)[0]?.args).toMatchObject({ title: ' $5.00 pagar', notes: ' $1.id' })
    expect(calls(0)[1]?.args.id).toBe('$1.id')
    expect(calls(1)[0]?.args.name).toBe(' $2.x')
    // El espacio añadido a las notas se quita al leerlas.
    expect(card.notes).toBe('$1.id')
  })

  it.each([
    ['id que parece una opción', (api: Api) => api.archive('--store')],
    ['id sin número', (api: Api) => api.update('BAN', {})],
    ['id que es una referencia', (api: Api) => api.getTasks(['BAN-1', '$1.id'])],
    ['clave de proyecto rara', (api: Api) => api.tasks('-x')],
    ['título vacío', (api: Api) => api.createLinked({ ...NEW, title: '  ' })],
    ['fecha que no existe', (api: Api) => api.update('BAN-1', { due: '2027-02-30' })],
    ['campo desconocido', (api: Api) => api.update('BAN-1', { titulo: 'privado' } as object)],
    ['identificador externo que es una referencia', (api: Api) => api.link('BAN-1', '$1.id', {})],
    ['acordado que no es un objeto', (api: Api) => api.setAgreed('BAN-1', 'privado' as unknown as Agreed)],
    ['posición negativa', (api: Api) => api.savePosition(-1)],
    ['cambios desde un número no entero', (api: Api) => api.changes(1.5)],
  ])('no lanza nada con %s', async (_name, act) => {
    const { run, api } = fake()
    expect((await errorOf(act(api))).code).toBe('datos_invalidos')
    expect(run).not.toHaveBeenCalled()
  })
})

type Api = ReturnType<typeof createOpenboardClient>

describe('createOpenboardClient · errores', () => {
  it.each([
    ['no se pudo lanzar', ran('', { end: 'no_inicio', code: null }), 'no_instalado'],
    ['tiempo agotado', ran('', { end: 'tiempo', code: null }), 'sin_respuesta'],
    ['cerrado por una señal', ran('', { code: null }), 'sin_respuesta'],
    ['salida demasiado grande', ran('', { end: 'salida', code: null }), 'respuesta_invalida'],
    ['sin tablero', failed('openboard: No OpenBoard data at C:\\privado.db. Open the app once, or pass --store <path>.'), 'sin_tablero'],
    ['versión antigua', failed("openboard: Unknown command 'connector-state'. Run `openboard help`."), 'version_antigua'],
    ['rechazo', failed("openboard: Call 1 (create_task): No project 'privado'. Nothing was saved."), 'rechazado'],
    ['texto ajeno que imita otro error', failed("openboard: Call 1 (create_task): 'Unknown command' privado. Nothing was saved."), 'rechazado'],
    ['respuesta que no es JSON', ran('privado <html>'), 'respuesta_invalida'],
    ['forma inesperada', batched({ ...CARD, status: 'privado' }, LINK, LINK), 'respuesta_invalida'],
    ['faltan respuestas', batched(CARD), 'respuesta_invalida'],
  ])('%s', async (_name, reply, code) => {
    const error = await errorOf(fake(reply).api.createLinked({ ...NEW, title: 'privado', notes: 'privado' }))
    expect(error.code).toBe(code)
    expect(error.message.length).toBeGreaterThan(20)
  })

  it('dice a qué tarjeta está ligado ya', async () => {
    const reply = failed('openboard: Call 2 (connect_task): kairo k1 is linked to BAN-2 already. Nothing was saved.\n')
    const error = await errorOf(fake(reply).api.createLinked(NEW))
    expect([error.code, error.cardId]).toEqual(['ya_enlazada', 'BAN-2'])
  })

  it('un error del propio lanzador no se filtra', async () => {
    const run: Run = async () => {
      throw new Error('Command failed: openboard privado')
    }
    const api = createOpenboardClient({ program: PROGRAM, run })
    expect((await errorOf(api.projects())).code).toBe('no_instalado')
  })

  it('exige rutas absolutas para el programa y el tablero', () => {
    expect(() => createOpenboardClient({ program: 'openboard' })).toThrowError(expect.objectContaining({ code: 'no_instalado' }))
    expect(() => createOpenboardClient({ program: PROGRAM, store: 'b.db' })).toThrowError(
      expect.objectContaining({ code: 'datos_invalidos' }),
    )
  })

  it('un programa que no existe es «no_instalado»', async () => {
    const api = createOpenboardClient({ program: join(tmpdir(), 'no-existe', 'openboard.exe') })
    expect((await errorOf(api.check())).code).toBe('no_instalado')
  })
})

describe('entorno del hijo', () => {
  it('es una lista cerrada, sin secretos, con el actor y el tablero', async () => {
    const run = vi.fn<Run>(async () => ran(STATE))
    const env = {
      Path: 'p', HOME: 'h', SystemRoot: 's', LANG: 'es', SUPABASE_URL: 'privado', N8N_TOKEN: 'privado',
      ANTHROPIC_API_KEY: 'privado', OPENBOARD_STORE: 'otro', OPENBOARD_ACTOR: 'otro', OTRA: 'x', TEMP: undefined,
    }
    const store = join(tmpdir(), 'b.db')
    await createOpenboardClient({ program: PROGRAM, store, env, run }).check()
    await createOpenboardClient({ program: PROGRAM, env, run }).check()
    const base = { Path: 'p', HOME: 'h', SystemRoot: 's', LANG: 'es', OPENBOARD_ACTOR: 'kairo' }
    expect(run.mock.calls[0]?.[2].env).toEqual({ ...base, OPENBOARD_STORE: store })
    expect(run.mock.calls[1]?.[2].env).toEqual(base)
  })
})

describe('runProcess', () => {
  const options = { env: { SystemRoot: process.env.SystemRoot ?? '' }, timeoutMs: 10_000 }
  const node = (script: string, extra: Partial<Parameters<Run>[2]> = {}) =>
    runProcess(process.execPath, ['-e', script], { ...options, ...extra })

  it('une los caracteres UTF-8 partidos entre trozos', async () => {
    const script = "const b=Buffer.from('ñ€');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),50)"
    await expect(node(script)).resolves.toMatchObject({ end: 'fin', code: 0, stdout: 'ñ€' })
  })

  it('escribe la entrada y devuelve el código y los errores', async () => {
    const script = 'process.stdin.pipe(process.stdout);process.stderr.write("mal");process.exitCode=1'
    await expect(node(script, { input: 'año' })).resolves.toEqual({ end: 'fin', code: 1, stdout: 'año', stderr: 'mal' })
  })

  it('corta un proceso que no termina', async () => {
    const run: Run = (_program, _args, given) => node('setInterval(()=>{},1000)', { timeoutMs: given.timeoutMs })
    const api = createOpenboardClient({ program: PROGRAM, run, timeoutMs: 300 })
    expect((await errorOf(api.projects())).code).toBe('sin_respuesta')
  })

  it('corta una salida que supera el límite', async () => {
    await expect(node('process.stdout.write("x".repeat(5000))', { maxBytes: 100 })).resolves.toMatchObject({ end: 'salida' })
  })

  it('aguanta que el hijo salga sin leer la entrada', async () => {
    await expect(node('process.exit(0)', { input: 'x'.repeat(8_000_000) })).resolves.toMatchObject({ end: 'fin', code: 0 })
  })
})

describe('findOpenboard', () => {
  it('usa la ruta configurada si existe', () => {
    const home = mkdtempSync(join(tmpdir(), 'kairo-ob-'))
    const configured = join(home, 'openboard.exe')
    writeFileSync(configured, '')
    expect(findOpenboard({ platform: 'win32', home, configured })).toBe(configured)
    expect(findOpenboard({ platform: 'win32', home, configured: join(home, 'no.exe') })).toBeNull()
    expect(findOpenboard({ platform: 'win32', home, configured: null })).toBeNull()
    rmSync(home, { recursive: true, force: true })
  })

  it('en Mac prueba los dos sitios conocidos, en orden', () => {
    const local = '/Users/a/.local/bin/openboard'
    const app = '/Applications/OpenBoard.app/Contents/Helpers/openboard'
    const find = (...present: string[]) =>
      findOpenboard({ platform: 'darwin', home: '/Users/a', configured: null, exists: (path) => present.includes(path) })
    expect(find(local, app)).toBe(local)
    expect(find(app)).toBe(app)
    expect(find()).toBeNull()
  })
})
