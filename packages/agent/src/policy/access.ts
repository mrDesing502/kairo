import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { LocalState } from '../store/sqlite-store.js'
import { readVaultRoot } from '../vault/vault.js'
import { checkPath, type PathCheck, type PathMode, type PathOptions } from './path-guard.js'
import { createRootsReader } from './roots.js'

export type Checker = (path: string, mode: PathMode) => PathCheck

const real = (folder: string) => {
  try {
    return realpathSync.native(folder)
  } catch {
    return resolve(folder)
  }
}

/** Dónde cae `folder` dentro de `project`: '' si es el mismo, `null` si está fuera. */
function within(project: string, folder: string): string | null {
  const path = relative(project, folder)
  return path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path) ? null : path
}

/** El único sitio que arma los permisos de Claude y de lo que se aplica, con los apuntes de este equipo. */
export function createAccess({ local, dataFolder, options = {} }: {
  local: LocalState
  /** La de `--datos`. */
  dataFolder: string
  options?: PathOptions
}) {
  const reader = createRootsReader(local)
  return {
    approved: () => reader.list(),
    /**
     * Permisos sobre `project`, que debe ser una carpeta aprobada o una subcarpeta directa de una.
     * Con `copy`, la única raíz es la copia, y lo protegido dentro del proyecto lo sigue estando en ella.
     */
    async checker(project: string, copy?: string): Promise<Checker> {
      const approved = (await reader.list()).some((root) => project === root || dirname(project) === root)
      const vault = await readVaultRoot(local)
      const exclude = [dataFolder]
      const readOnly = vault === null ? [] : [vault]
      if (copy !== undefined) {
        const protect = (list: string[], folder: string) => {
          const inside = within(real(project), real(folder))
          if (inside !== null) list.push(join(copy, inside))
          // La carpeta contiene al proyecto: toda la copia hereda la protección.
          else if (within(real(folder), real(project)) !== null) list.push(copy)
        }
        protect(exclude, dataFolder)
        if (vault !== null) protect(readOnly, vault)
      }
      const roots = approved ? [copy ?? project] : []
      return (path, mode) => checkPath(path, mode, roots, { ...options, exclude, readOnly })
    },
  }
}

export type Access = ReturnType<typeof createAccess>
