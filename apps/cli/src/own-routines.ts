import type { LocalState } from '@kairo/agent'
import { isRoutineStep, isValidRoutineName, readRoutineRequest, routineKey, splitRoutineSteps } from '@kairo/core'
import { z } from 'zod'

const KEY = 'rutinas'
/** Adonde va lo que no se pudo leer antes de guardar encima. */
const ASIDE = 'rutinas.ilegibles'
const MAX_ROUTINES = 20
const MAX_STEPS = 10
const MAX_DEFINITION = 500

const routineSchema = z.strictObject({
  name: z.string().min(1).max(60),
  steps: z.array(z.string().min(1).max(MAX_DEFINITION)).min(1).max(MAX_STEPS),
})
const routinesSchema = z.array(routineSchema).max(MAX_ROUTINES)

export type OwnRoutine = z.infer<typeof routineSchema>
export type OwnRoutineQuestion = { kind: 'rutina-guardar'; routine: OwnRoutine }

type Reply = { text: string; ask?: OwnRoutineQuestion }

type Deps = {
  local: LocalState
  now: () => Date
  /** Ejecuta un paso como si se hubiera escrito. */
  run: (step: string) => Promise<string>
  /** Si hay una pregunta esperando respuesta. */
  waiting: () => boolean
  announce?: (text: string) => void
}

const UNREADABLE = 'No puedo leer las rutinas guardadas en este equipo; no las toqué.'
const EXAMPLE = 'No tienes rutinas. Crea una así: cuando diga modo estudio: empiezo leer, qué sigue'
const USAGE = 'Usa /rutinas o /rutinas quitar <n>.'

const numbered = (steps: string[]) => steps.map((step, index) => `  ${index + 1}. ${step}`)

export function createOwnRoutineCommands({ local, now, run, waiting, announce }: Deps) {
  /** La rutina en marcha y los pasos que faltan. Solo en memoria. */
  let current: { name: string; rest: string[] } | null = null

  /** `null` si lo guardado no se puede leer. */
  async function load(): Promise<OwnRoutine[] | null> {
    const raw = await local.get(KEY)
    if (raw === null) return []
    try {
      return routinesSchema.safeParse(JSON.parse(raw)).data ?? null
    } catch {
      return null
    }
  }

  const save = (routines: OwnRoutine[]) => local.set(KEY, JSON.stringify(routines))
  const same = (a: string, b: string) => routineKey(a) === routineKey(b)
  const full = `Ya tienes ${MAX_ROUTINES} rutinas: borra alguna antes (/rutinas).`

  async function propose(name: string, definition: string): Promise<Reply> {
    if (definition.length > MAX_DEFINITION) return { text: `La rutina admite hasta ${MAX_DEFINITION} caracteres.` }
    if (!isValidRoutineName(name, now())) {
      return { text: `«${name}» no sirve como nombre: usa de 2 a 60 caracteres que no signifiquen ya otra cosa.` }
    }
    const split = splitRoutineSteps(definition, now())
    if (!split.ok) return { text: `No entiendo o no permito el paso «${split.step}». No creé la rutina.` }
    const { steps } = split
    if (steps.length === 0) return { text: 'La rutina necesita al menos un paso.' }
    if (steps.length > MAX_STEPS) return { text: `La rutina admite hasta ${MAX_STEPS} pasos.` }
    const routines = await load()
    const existing = routines?.find((each) => same(each.name, name))
    if (routines && !existing && routines.length >= MAX_ROUTINES) return { text: full }
    const notes = [
      ...(existing ? [`Ya tienes «${existing.name}»: la reemplaza.`] : []),
      ...(routines ? [] : ['Las rutinas guardadas no se pueden leer: si guardas esta, las aparto y empiezo de nuevo.']),
    ]
    return {
      text: [`Rutina «${name}»:`, ...numbered(steps), ...notes, '¿La guardo? (s/n)'].join('\n'),
      ask: { kind: 'rutina-guardar', routine: { name, steps } },
    }
  }

  async function keep(routine: OwnRoutine): Promise<string> {
    let routines = await load()
    if (!routines) {
      await local.set(ASIDE, (await local.get(KEY)) ?? '')
      routines = []
    }
    const index = routines.findIndex((each) => same(each.name, routine.name))
    if (index >= 0) routines[index] = routine
    else if (routines.length >= MAX_ROUTINES) return full
    else routines.push(routine)
    await save(routines)
    return `Guardada. Di «${routine.name}» para usarla.`
  }

  async function list(): Promise<string> {
    const routines = await load()
    if (!routines) return UNREADABLE
    if (routines.length === 0) return EXAMPLE
    const lines = routines.map(({ name, steps }, index) => `  ${index + 1}. ${name}: ${steps.join(' · ')}`)
    return ['Rutinas:', ...lines].join('\n')
  }

  /** Borra la que elija `pick`, o responde `missing`. */
  async function remove(pick: (routines: OwnRoutine[]) => number, missing: (count: number) => string): Promise<string> {
    const routines = await load()
    if (!routines) return UNREADABLE
    if (routines.length === 0) return EXAMPLE
    const index = pick(routines)
    const found = routines[index]
    if (!found) return missing(routines.length)
    await save(routines.toSpliced(index, 1))
    return `Borré la rutina «${found.name}».`
  }

  /** La deja y dice qué faltaba. */
  function leave(): string {
    if (!current) return 'No hay ninguna rutina en marcha.'
    const { name, rest } = current
    current = null
    return `Dejé la rutina «${name}»: faltaba ${rest.map((step) => `«${step}»`).join(', ')}.`
  }

  /** Ejecuta los pasos hasta terminar o hasta que uno deje una pregunta. */
  async function advance(out: string[]): Promise<string> {
    while (current && !waiting()) {
      const step = current.rest.shift()
      if (step === undefined) break
      if (!isRoutineStep(step, now())) {
        out.push(`▸ ${step}\nEse paso no se permite en una rutina. Dejé la rutina «${current.name}».`)
        current = null
        break
      }
      let text: string
      try {
        text = await run(step)
      } catch (error) {
        current = null
        throw error
      }
      const block = `▸ ${step}\n${text}`
      // Lo hecho no espera a que termine un paso lento.
      if (current.rest.length > 0 && !waiting() && announce) announce(block)
      else out.push(block)
    }
    if (current?.rest.length === 0) current = null
    return out.join('\n')
  }

  return {
    /** Las frases de crear, listar, borrar y dejar; `null` si la línea es otra cosa. */
    async say(line: string): Promise<Reply | null> {
      const request = readRoutineRequest(line)
      switch (request?.kind) {
        case undefined:
          return null
        case 'crear':
          return propose(request.name, request.definition)
        case 'listar':
          return { text: await list() }
        case 'borrar': {
          const { name } = request
          return { text: await remove((all) => all.findIndex((each) => same(each.name, name)), () => `No tengo la rutina «${name}».`) }
        }
        case 'dejar':
          return { text: leave() }
      }
    },

    /** `/rutinas`. */
    async command(argument: string): Promise<string> {
      if (!argument) return list()
      const number = /^quitar (\d+)$/i.exec(argument)?.[1]
      if (!number) return USAGE
      return remove(() => Number(number) - 1, (count) => `Escribe un número del 1 al ${count}.`)
    },

    /** `null` si la línea no es un sí ni un no. */
    async answer({ routine }: OwnRoutineQuestion, line: string): Promise<string | null> {
      if (/^(s|si|sí)$/i.test(line)) return keep(routine)
      return /^(n|no)$/i.test(line) ? 'No la guardé.' : null
    },

    /** La rutina que se llama así, el aviso de que no se pueden leer, o `null`. */
    async find(line: string): Promise<OwnRoutine | { warning: string } | null> {
      const routines = await load()
      if (!routines) return { warning: UNREADABLE }
      return routines.find((each) => same(each.name, line)) ?? null
    },

    async start({ name, steps }: OwnRoutine): Promise<string> {
      // Nunca dos a la vez.
      if (current) return `Ya está en marcha la rutina «${current.name}».`
      current = { name, rest: [...steps] }
      return advance([])
    },

    /** Tras contestar una pregunta: si no queda otra, sigue con los pasos que faltan. */
    async resume(reply: string): Promise<string> {
      if (!current || waiting()) return reply
      if (announce && reply) announce(reply)
      return advance(announce || !reply ? [] : [reply])
    },

    running: () => current !== null,
    leave,
    forget: () => void (current = null),
  }
}
