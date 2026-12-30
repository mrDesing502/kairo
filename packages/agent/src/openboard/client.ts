/** El comando `openboard`: el tablero local. Se lanza sin intérprete y con un entorno cerrado. */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, isAbsolute, posix } from 'node:path'
import { z } from 'zod'
import * as s from './schemas.js'

const CONNECTOR = 'kairo'
const TIMEOUT_MS = 15_000
const MAX_BYTES = 64 * 1024 * 1024

export type OpenboardErrorCode =
  | 'no_instalado'
  | 'sin_tablero'
  | 'version_antigua'
  | 'ya_enlazada'
  | 'sin_respuesta'
  | 'rechazado'
  | 'respuesta_invalida'
  | 'datos_invalidos'

/** El mensaje nunca repite lo que dijo OpenBoard: puede llevar títulos o notas. */
export class OpenboardError extends Error {
  override name = 'OpenboardError'
  constructor(
    readonly code: OpenboardErrorCode,
    message: string,
    /** Con `ya_enlazada`, la tarjeta que ya tiene ese identificador. */
    readonly cardId?: string,
  ) {
    super(message)
  }
}

export type Ran = { end: 'fin' | 'tiempo' | 'salida' | 'no_inicio'; code: number | null; stdout: string; stderr: string }

export type Run = (
  program: string,
  args: string[],
  options: { env: Record<string, string>; input?: string; timeoutMs: number; maxBytes?: number },
) => Promise<Ran>

export const runProcess: Run = (program, args, { env, input, timeoutMs, maxBytes = MAX_BYTES }) =>
  new Promise((resolve) => {
    const failed: Ran = { end: 'no_inicio', code: null, stdout: '', stderr: '' }
    try {
      const child = execFile(
        program,
        args,
        {
          cwd: dirname(program), env, shell: false, windowsHide: true, encoding: 'buffer',
          timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: maxBytes,
        },
        (error, stdout, stderr) => {
          // Se decodifica al final: un carácter puede llegar partido entre dos trozos.
          const out = { stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') }
          if (!error) return resolve({ end: 'fin', code: 0, ...out })
          const code: unknown = error.code
          if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return resolve({ end: 'salida', code: null, ...out })
          if (error.killed) return resolve({ end: 'tiempo', code: null, ...out })
          if (typeof code === 'string') return resolve(failed)
          resolve({ end: 'fin', code: typeof code === 'number' ? code : null, ...out })
        },
      )
      // El hijo puede salir sin leer toda la entrada (EPIPE).
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    } catch {
      resolve(failed)
    }
  })

/** Lo necesario para arrancar y encontrar el tablero: ningún secreto de Kairo. */
const PASSED_ENV = new Set(
  ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'LANG', 'XDG_DATA_HOME']
    .map((name) => name.toUpperCase()),
)

function childEnv(source: Record<string, string | undefined>, store?: string): Record<string, string> {
  const passed = Object.entries(source).filter(
    (entry): entry is [string, string] => PASSED_ENV.has(entry[0].toUpperCase()) && entry[1] !== undefined,
  )
  return { ...Object.fromEntries(passed), OPENBOARD_ACTOR: CONNECTOR, ...(store ? { OPENBOARD_STORE: store } : {}) }
}

/** La configurada o, en Mac, donde la deja el instalador. No se busca en el PATH. */
export function findOpenboard({
  platform, home, configured, exists = existsSync,
}: {
  platform: NodeJS.Platform
  home: string
  configured: string | null
  exists?: (path: string) => boolean
}): string | null {
  const known =
    platform === 'darwin'
      ? [posix.join(home, '.local/bin/openboard'), '/Applications/OpenBoard.app/Contents/Helpers/openboard']
      : []
  return [...(configured ? [configured] : []), ...known].find((path) => exists(path)) ?? null
}

/**
 * En un lote, un texto que empieza por `$N.` se toma como referencia a otra respuesta. Con un espacio
 * delante no: OpenBoard lo recorta de títulos y nombres, y de las notas lo quita `readNotes`.
 */
const guard = (text: string) => (/^ *\$\+?\d+\./.test(text) ? ` ${text}` : text)
const readNotes = <T extends { notes: string }>(card: T): T =>
  /^ +\$\+?\d+\./.test(card.notes) ? { ...card, notes: card.notes.slice(1) } : card

const cardSchema = s.cardSchema.transform(readNotes)

type Call = { tool: string; args: Record<string, unknown> }

const call = (tool: string, args: Record<string, unknown>): Call => ({ tool, args })
const agreedCall = (id: string, agreed: s.Agreed) =>
  call('set_connection_state', { id, connector: CONNECTOR, agreed: JSON.stringify(agreed) })
const textArgs = <T extends { title?: string; notes?: string }>(args: T): T => ({
  ...args,
  ...(args.title === undefined ? {} : { title: guard(args.title) }),
  ...(args.notes === undefined ? {} : { notes: guard(args.notes) }),
})

function input<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  // Solo los nombres de los campos: los valores pueden ser privados.
  const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? name)))]
  throw new OpenboardError('datos_invalidos', `Datos no válidos para OpenBoard: ${fields.join(', ')}.`)
}

const invalid = () =>
  new OpenboardError('respuesta_invalida', 'OpenBoard respondió con una forma inesperada.')

function output<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw invalid()
  return parsed.data
}

function json(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // El error de `JSON.parse` cita el texto.
    throw invalid()
  }
}

const changeLines = (text: string): s.Change[] =>
  text.split('\n').filter((line) => line.trim()).map((line) => output(s.changeSchema, json(line)))

/** Traduce el fallo sin copiar `stderr`: solo se sacan la herramienta y el id de la tarjeta. */
function failure({ end, code, stderr }: Ran): OpenboardError | null {
  if (end === 'no_inicio') {
    return new OpenboardError('no_instalado', 'No se pudo abrir OpenBoard. Instálalo o revisa OPENBOARD_BIN.')
  }
  if (end === 'salida') return new OpenboardError('respuesta_invalida', 'La respuesta de OpenBoard supera los 64 MB.')
  if (end === 'tiempo' || code === null) {
    return new OpenboardError('sin_respuesta', 'OpenBoard no respondió a tiempo. No se sabe si guardó los cambios.')
  }
  if (code === 0) return null
  if (/^openboard: No OpenBoard data at /.test(stderr)) {
    return new OpenboardError('sin_tablero', 'No hay tablero de OpenBoard. Abre la aplicación una vez.')
  }
  if (/^openboard: Unknown command /.test(stderr)) {
    return new OpenboardError('version_antigua', 'Esta versión de OpenBoard es antigua. Actualízala.')
  }
  const linked = / is linked to ([A-Z][A-Z0-9]*-\d+) already\. Nothing was saved\.\s*$/.exec(stderr)?.[1]
  if (linked) {
    return new OpenboardError('ya_enlazada', `Ese elemento ya está ligado a la tarjeta ${linked}.`, linked)
  }
  const tool = /^openboard: Call \d+ \(([a-z_]+)\):/.exec(stderr)?.[1]
  return new OpenboardError(
    'rechazado',
    tool ? `OpenBoard rechazó la operación ${tool}. No se guardó nada.` : 'OpenBoard rechazó la operación.',
  )
}

export type OpenboardOptions = {
  program: string
  store?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  run?: Run
}

export function createOpenboardClient({
  program, store, env = process.env, timeoutMs = TIMEOUT_MS, run = runProcess,
}: OpenboardOptions) {
  // Una ruta relativa dejaría la elección al PATH o a la carpeta actual.
  if (!isAbsolute(program)) throw new OpenboardError('no_instalado', 'La ruta de OpenBoard debe ser absoluta.')
  if (store !== undefined && !isAbsolute(store)) {
    throw new OpenboardError('datos_invalidos', 'La ruta del tablero de OpenBoard debe ser absoluta.')
  }
  const childVariables = childEnv(env, store)

  async function exec(args: string[], stdin?: string): Promise<string> {
    let ran: Ran
    try {
      ran = await run(program, args, { env: childVariables, input: stdin, timeoutMs })
    } catch {
      // El error de Node repite los argumentos.
      throw new OpenboardError('no_instalado', 'No se pudo abrir OpenBoard. Instálalo o revisa OPENBOARD_BIN.')
    }
    const error = failure(ran)
    if (error) throw error
    return ran.stdout
  }

  /** Una sola transacción: o se guarda todo o nada. */
  async function batch(calls: Call[]): Promise<unknown[]> {
    const lines = calls.map((each) => JSON.stringify(each)).join('\n')
    const reply = output(s.batchReplySchema, json(await exec(['batch'], `${lines}\n`)))
    if (reply.answers.length !== calls.length) throw invalid()
    return reply.answers
  }

  /** La respuesta que interesa es la primera del lote. */
  async function first<T>(schema: z.ZodType<T>, ...calls: Call[]): Promise<T> {
    return output(schema, (await batch(calls))[0])
  }

  const state = async () => output(s.connectorStateSchema, json(await exec(['connector-state', CONNECTOR])))
  const cardId = (id: string) => input(s.cardIdSchema, id, 'id')
  const agreedOf = (agreed: s.Agreed) => input(s.agreedSchema, agreed, 'agreed')
  const thenAgreed = (id: string, agreed?: s.Agreed) => (agreed === undefined ? [] : [agreedCall(id, agreedOf(agreed))])

  async function cardAction(tool: string, id: string, agreed?: s.Agreed) {
    const card = cardId(id)
    return first(cardSchema, call(tool, { id: card }), ...thenAgreed(card, agreed))
  }

  return {
    /** Soporte de conectores y tablero disponible. No hay forma de preguntar la versión. */
    async check(): Promise<void> {
      await state()
    },

    async projects(): Promise<s.Project[]> {
      return output(z.array(s.projectSchema), json(await exec(['projects'])))
    },

    async createProject(name: string) {
      const valid = input(s.titleSchema, name, 'name')
      return first(s.projectSchema, call('create_project', { name: guard(valid) }))
    },

    /** Con las hechas; `archived` pide solo las archivadas. */
    async tasks(projectKey: string, { archived = false }: { archived?: boolean } = {}) {
      const project = input(s.projectKeySchema, projectKey, 'project')
      return first(z.array(s.listedTaskSchema), call('list_tasks', { project, include_done: true, archived }))
    },

    /** En el orden pedido. Si falta una, falla el lote entero. */
    async getTasks(ids: string[]): Promise<s.Card[]> {
      const calls = ids.map((id) => call('get_task', { id: cardId(id) }))
      if (calls.length === 0) return []
      return output(z.array(cardSchema), await batch(calls))
    },

    /** `replaces`: la tarjeta cuyo enlace quedó colgando; se suelta en el mismo lote. */
    async createLinked(card: s.NewCard, replaces?: string) {
      const { outsideId, agreed, ...fields } = input(s.newCardSchema, card, 'card')
      const dropped =
        replaces === undefined ? [] : [call('disconnect_task', { id: cardId(replaces), connector: CONNECTOR })]
      const made = `$${dropped.length + 1}.id`
      const answers = await batch([
        ...dropped,
        call('create_task', textArgs(fields)),
        call('connect_task', { id: made, connector: CONNECTOR, outside_id: outsideId }),
        agreedCall(made, agreed),
      ])
      return output(cardSchema, answers[dropped.length])
    },

    /** Varios cambios a una tarjeta y lo acordado, todo en un lote. */
    async write(
      id: string,
      { restore = false, patch, archive = false }: s.CardChange,
      agreed: s.Agreed,
    ): Promise<void> {
      const card = cardId(id)
      const fields = patch && textArgs(input(s.patchSchema, patch, 'patch'))
      await batch([
        ...(restore ? [call('restore_task', { id: card })] : []),
        ...(fields ? [call('update_task', { id: card, ...fields })] : []),
        ...(archive ? [call('archive_task', { id: card })] : []),
        agreedCall(card, agreedOf(agreed)),
      ])
    },

    async update(id: string, patch: s.CardPatch, agreed?: s.Agreed) {
      const card = cardId(id)
      const fields = textArgs(input(s.patchSchema, patch, 'patch'))
      return first(cardSchema, call('update_task', { id: card, ...fields }), ...thenAgreed(card, agreed))
    },

    archive: (id: string, agreed?: s.Agreed) => cardAction('archive_task', id, agreed),
    restore: (id: string, agreed?: s.Agreed) => cardAction('restore_task', id, agreed),

    /**
     * Liga una tarjeta existente. Ojo: si ya estaba ligada a otro identificador de Kairo, OpenBoard
     * mueve el enlace sin avisar; mira antes `connections()`.
     */
    async link(id: string, outsideId: string, agreed: s.Agreed): Promise<s.Connection> {
      const card = cardId(id)
      const outside = input(s.outsideIdSchema, outsideId, 'outsideId')
      const answers = await batch([
        call('connect_task', { id: card, connector: CONNECTOR, outside_id: outside }),
        agreedCall(card, agreedOf(agreed)),
      ])
      return output(s.connectionSchema, answers[1])
    },

    async setAgreed(id: string, agreed: s.Agreed) {
      return first(s.connectionSchema, agreedCall(cardId(id), agreedOf(agreed)))
    },

    async connections() {
      return first(z.array(s.connectionSchema), call('list_connections', { connector: CONNECTOR }))
    },

    /** Sin `since` parte de la posición guardada. Lo escrito por Kairo no aparece. */
    async changes(since?: number): Promise<s.Change[]> {
      const from = since === undefined ? [] : ['--since', String(input(s.positionSchema, since, 'since'))]
      return changeLines(await exec(['changes', '--connector', CONNECTOR, ...from]))
    },

    /** El historial completo, también lo escrito por Kairo. */
    async history(): Promise<s.Change[]> {
      return changeLines(await exec(['changes', '--since', '0']))
    },

    async position(): Promise<number> {
      return (await state()).position
    },

    async savePosition(seq: number): Promise<void> {
      const position = input(s.positionSchema, seq, 'seq')
      await first(s.connectorStateSchema, call('connector_state', { connector: CONNECTOR, position }))
    },
  }
}

export type OpenboardClient = ReturnType<typeof createOpenboardClient>
