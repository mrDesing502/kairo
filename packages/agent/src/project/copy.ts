import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { Git } from './git.js'

const OLD_MS = 2 * 60 * 60 * 1000
const NAME = /^copia-[A-Za-z0-9]{6}$/

/** La carpeta propia de las copias, con su ruta real. */
export function copiesFolder(tempDir: string): string {
  const folder = join(realpathSync.native(tempDir), 'kairo-trabajo')
  mkdirSync(folder, { recursive: true })
  // Si alguien la cambió por un enlace, no se escribe ni se borra a través de él.
  if (!lstatSync(folder).isDirectory()) throw new Error('La carpeta temporal de Kairo no es una carpeta.')
  return folder
}

// En Windows otro proceso puede tener un archivo abierto un momento.
const remove = (path: string) => rm(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })

/**
 * Un clon que comparte objetos, en `base`: no escribe nada en el `.git` del proyecto
 * ni hereda su configuración local, sus filtros o sus hooks.
 */
export async function makeCopy(git: Git, base: string, project: string, commit: string, signal: AbortSignal) {
  const job = mkdtempSync(join(base, 'copia-'))
  const dispose = () => remove(job)
  try {
    const root = join(job, 'repo')
    const hooks = join(job, 'hooks')
    mkdirSync(hooks)
    const config = [`core.hooksPath=${hooks}`, 'core.symlinks=false', 'core.fsmonitor=false']
    await git(
      null,
      ['clone', '--quiet', '--shared', '--no-checkout', '--template=', ...config.flatMap((each) => ['--config', each]), '--', project, root],
      { signal },
    )
    await git(root, ['-c', `core.hooksPath=${hooks}`, 'checkout', '--quiet', '--detach', commit, '--'], { signal })
    return { root, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

/** Borra las copias propias que quedaron de un corte. No sigue enlaces ni toca otra cosa. */
export async function sweepCopies(base: string, now = Date.now()): Promise<void> {
  for (const entry of await readdir(base, { withFileTypes: true })) {
    if (!entry.isDirectory() || !NAME.test(entry.name)) continue
    const path = join(base, entry.name)
    try {
      if (now - (await lstat(path)).mtimeMs > OLD_MS) await remove(path)
    } catch {
      // Ocupada: se intenta en el próximo arranque.
    }
  }
}
