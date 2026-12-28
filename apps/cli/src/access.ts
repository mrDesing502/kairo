import {
  checkPath,
  checkRoot,
  createRoots,
  readVaultRoot,
  saveVaultRoot,
  type History,
  type LocalState,
} from '@kairo/agent'
import {
  editPreferences,
  MAX_SUMMARY,
  PREFERENCES_ID,
  readPreferences,
  wallClock,
  type AnyRec,
  type Clock,
  type Device,
  type Preferences,
  type Store,
} from '@kairo/core'
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { render, visible } from './show.js'

/** Preguntas que esperan un «sí». Guardan exactamente lo que se mostró. */
export type AccessQuestion =
  | { kind: 'carpeta'; input: string; real: string }
  | { kind: 'vault'; input: string; real: string }
  | { kind: 'preferencias'; summary: string }

export type AccessReply = { text: string; ask?: AccessQuestion }

type Deps = {
  store: Store
  local: LocalState
  history?: History
  dataFolder?: string
  clock: Clock
  device: Device
  now: () => Date
  baseDir: string
  syncLater: () => void
}

/** Holgado para 2000 caracteres: evita leer un archivo enorme. */
const MAX_BYTES = 16_000
const CONFIRM = 'Escribe «sí»; cualquier otra respuesta no cambia nada.'
const PC_ONLY = 'El vault se usa solo en la PC.'

/** «Copiar como ruta» de Windows la trae entre comillas. */
const unquote = (text: string) => text.replace(/^(["'])(.*)\1$/, '$2')

/** Lo que sigue a la primera palabra, sin partir: las rutas llevan espacios. */
function split(argument: string): [string, string] {
  const [, verb = '', rest = ''] = /^(\S*)\s*(.*)$/s.exec(argument) ?? []
  return [verb.toLowerCase(), unquote(rest)]
}

export function createAccessCommands(deps: Deps) {
  const { store, local, history: log, dataFolder, clock, device, now, baseDir, syncLater } = deps
  const options = { exclude: dataFolder ? [dataFolder] : [] }
  const roots = createRoots(local, options)

  const absolute = (path: string) => (isAbsolute(path) ? path : resolve(baseDir || process.cwd(), path))
  const note = (action: string, target: string) =>
    log?.add({ at: now().toISOString(), orderId: null, action, target, outcome: 'ok' })

  /** Muestra la ruta real y pregunta. */
  function propose(kind: 'carpeta' | 'vault', path: string, warning: string): AccessReply {
    const input = absolute(path)
    const checked = checkRoot(input, options)
    if (!checked.allowed) return { text: `No se puede usar esa carpeta. ${checked.reason}` }
    return {
      text: `${warning}\n  ${visible(checked.real)}\n${CONFIRM}`,
      ask: { kind, input, real: checked.real },
    }
  }

  async function preferencesRecord(): Promise<AnyRec | undefined> {
    return (await store.list('settings')).find((record) => record.id === PREFERENCES_ID)
  }

  async function savePreferences(patch: Preferences): Promise<boolean> {
    const record = editPreferences(await preferencesRecord(), patch, { clock, createdAt: now().toISOString() })
    if (!record) return false
    await store.saveLocal(record)
    syncLater()
    return true
  }

  /** El texto que subiría, o el motivo por el que no. */
  function readSummary(path: string): { summary: string } | { problem: string } {
    const file = absolute(path)
    // El mismo filtro de secretos que para Claude: un `.env` no se sube ni por error.
    const checked = checkPath(file, 'leer', [dirname(file)], options)
    if (!checked.allowed) return { problem: `No puedo leer ese archivo. ${checked.reason}` }
    const tooLong = `El resumen admite hasta ${MAX_SUMMARY} caracteres.`
    try {
      const found = statSync(checked.real)
      if (!found.isFile()) return { problem: 'Eso no es un archivo.' }
      if (found.size > MAX_BYTES) return { problem: tooLong }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(checked.real))
      const summary = text.replace(/\r\n?/g, '\n').trim()
      if (summary === '') return { problem: 'El archivo está vacío.' }
      if (summary.includes('\u0000')) return { problem: 'El archivo no es de texto.' }
      return summary.length > MAX_SUMMARY ? { problem: tooLong } : { summary }
    } catch {
      return { problem: 'No pude leer ese archivo como texto.' }
    }
  }

  return {
    async folders(argument: string): Promise<AccessReply> {
      const [verb, value] = split(argument)
      if (verb === 'agregar' && value) return propose('carpeta', value, 'Claude podrá leer y editar lo que hay en:')
      const folders = await roots.list()
      if (verb === 'quitar') {
        const folder = /^\d+$/.test(value) ? folders[Number(value) - 1] : undefined
        if (folder === undefined) return { text: 'Usa /carpetas quitar <n>, con el número que muestra /carpetas.' }
        await roots.remove(folder)
        note('carpeta-quitar', folder)
        return { text: `Quitada: ${visible(folder)}` }
      }
      if (verb !== '') return { text: 'Usa /carpetas, /carpetas agregar <ruta> o /carpetas quitar <n>.' }
      if (folders.length === 0) return { text: 'No hay carpetas aprobadas en este equipo.' }
      const lines = folders.map((folder, index) => `  ${index + 1}. ${visible(folder)}`)
      return { text: `Carpetas aprobadas en este equipo:\n${lines.join('\n')}` }
    },

    async vault(argument: string): Promise<AccessReply> {
      const [verb, value] = split(argument)
      const current = await readVaultRoot(local)
      if (verb === 'quitar') {
        if (current === null) return { text: 'No hay vault configurado.' }
        await saveVaultRoot(local, null)
        note('vault-quitar', current)
        return { text: 'Vault quitado.' }
      }
      if (device !== 'pc') return { text: PC_ONLY }
      if (verb === 'usar' && value) return propose('vault', value, 'Kairo leerá notas de este vault:')
      if (verb !== '') return { text: 'Usa /vault, /vault usar <ruta> o /vault quitar.' }
      return { text: current === null ? 'No hay vault configurado.' : `Vault: ${visible(current)}` }
    },

    async preferences(argument: string): Promise<AccessReply> {
      const [verb, value] = split(argument)
      if (verb === 'usar' && value) {
        const read = readSummary(value)
        if ('problem' in read) return { text: read.problem }
        const text = [
          'Esto es lo que subiría a la nube, completo:',
          ...render(read.summary, '  '),
          `¿Guardarlo? ${CONFIRM}`,
        ].join('\n')
        return { text, ask: { kind: 'preferencias', summary: read.summary } }
      }
      if (verb === 'quitar') {
        if (!(await savePreferences({ summary: '', approvedAt: null }))) return { text: 'No había ningún resumen.' }
        note('preferencias-quitar', PREFERENCES_ID)
        return { text: 'El resumen quedó vacío.' }
      }
      if (verb !== '') return { text: 'Usa /preferencias, /preferencias usar <archivo> o /preferencias quitar.' }
      const { summary } = readPreferences(await preferencesRecord())
      if (summary === '') return { text: 'No hay resumen de preferencias aprobado.' }
      return { text: ['Resumen aprobado:', ...render(summary, '  ')].join('\n') }
    },

    history(argument: string): string {
      const limit = /^\d+$/.test(argument) ? Math.min(Number(argument), 100) : 10
      const entries = log?.list(limit) ?? []
      if (entries.length === 0) return 'El historial está vacío.'
      return entries
        .map(({ at, action, target, outcome }) => {
          const { date, time } = wallClock(new Date(at))
          return visible(`${date} ${time} · ${action} · ${target} · ${outcome}`)
        })
        .join('\n')
    },

    async answer(question: AccessQuestion, line: string): Promise<AccessReply> {
      const yes = line.normalize('NFC').toLowerCase() === 'sí'
      if (question.kind === 'preferencias') {
        if (!yes) return { text: 'No guardé nada.' }
        await savePreferences({ summary: question.summary, approvedAt: now().toISOString() })
        note('preferencias-usar', PREFERENCES_ID)
        return { text: 'Guardado: el resumen se sincroniza con tus equipos.' }
      }
      if (!yes) return { text: question.kind === 'carpeta' ? 'No agregué la carpeta.' : 'No configuré el vault.' }
      // Otra vez, por si la ruta cambió de destino mientras se preguntaba.
      const checked = checkRoot(question.input, options)
      if (!checked.allowed || checked.real !== question.real) {
        return { text: 'La carpeta cambió desde que la mostré; vuelve a intentarlo.' }
      }
      if (question.kind === 'vault') {
        await saveVaultRoot(local, question.real)
        note('vault-usar', question.real)
        return { text: `Vault configurado: ${visible(question.real)}` }
      }
      const added = await roots.add(question.real)
      if (!added.allowed) return { text: `No se puede usar esa carpeta. ${added.reason}` }
      note('carpeta-agregar', added.real)
      return { text: `Agregada: ${visible(added.real)}` }
    },
  }
}
