import { realpathSync } from 'node:fs'
import { z } from 'zod'
import type { LocalState } from '../store/sqlite-store.js'
import { checkRoot, type PathCheck, type PathOptions } from './path-guard.js'

const KEY = 'carpetas'

const listSchema = z.array(z.string().min(1).max(4096))

// En apuntes del equipo, no en un registro: nada de fuera puede aprobar una carpeta. Dañado: ninguna.
async function read(local: LocalState): Promise<string[]> {
  try {
    return listSchema.parse(JSON.parse((await local.get(KEY)) ?? '[]'))
  } catch {
    return []
  }
}

function unmoved(folder: string): boolean {
  try {
    return realpathSync.native(folder) === folder
  } catch {
    return false
  }
}

/** Lo único que deben recibir las herramientas de Claude. Una carpeta que ahora apunta a otro sitio no cuenta. */
export function createRootsReader(local: LocalState) {
  return {
    list: async (): Promise<string[]> => (await read(local)).filter(unmoved),
  }
}

/** Solo para la interfaz de Kairo. */
export function createRoots(local: LocalState, options: PathOptions = {}) {
  const save = (folders: string[]) => local.set(KEY, JSON.stringify(folders))
  return {
    list: () => read(local),
    async add(path: string): Promise<PathCheck> {
      const checked = checkRoot(path, options)
      if (!checked.allowed) return checked
      const folders = await read(local)
      if (!folders.includes(checked.real)) await save([...folders, checked.real])
      return checked
    },
    async remove(folder: string): Promise<void> {
      await save((await read(local)).filter((each) => each !== folder))
    },
  }
}
