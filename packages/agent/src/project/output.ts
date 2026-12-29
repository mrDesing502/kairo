/** La salida de los comandos: se queda en este equipo, nunca sube. */
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const KEPT = 50

const folderOf = (dataFolder: string) => join(dataFolder, 'salidas')

const logs = (folder: string) => readdirSync(folder).filter((name) => name.endsWith('.log'))

/** Deja solo las más recientes; la recién escrita no se toca. */
function prune(folder: string, current: string) {
  const older = logs(folder)
    .filter((name) => name !== current)
    .map((name) => ({ path: join(folder, name), at: statSync(join(folder, name)).mtimeMs }))
    .sort((a, b) => b.at - a.at)
    .slice(KEPT - 1)
  for (const { path } of older) rmSync(path, { force: true })
}

/** `false` si no se pudo guardar. La cabecera acaba en la primera línea en blanco. */
export function saveOutput(dataFolder: string, orderId: string, header: string, body: Buffer): boolean {
  // El identificador llega de la nube: no forma una ruta si no es un UUID.
  if (!z.guid().safeParse(orderId).success) return false
  const folder = folderOf(dataFolder)
  const name = `${orderId.toLowerCase()}.log`
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, name)
    rmSync(file, { force: true })
    writeFileSync(file, Buffer.concat([Buffer.from(`${header}\n\n`), body]), { flag: 'wx', mode: 0o600 })
  } catch {
    return false
  }
  try {
    prune(folder, name)
  } catch {
    // Sobrar una vieja no quita que esta se guardó.
  }
  return true
}

/** La salida guardada cuyo identificador empieza por `ref`; `null` si no hay y `varias` si no basta. */
export function readOutput(dataFolder: string, ref: string): { text: string } | 'varias' | null {
  const prefix = ref.toLowerCase()
  try {
    const folder = folderOf(dataFolder)
    const [first, ...others] = logs(folder).filter((name) => name.startsWith(prefix))
    if (first === undefined) return null
    return others.length > 0 ? 'varias' : { text: readFileSync(join(folder, first), 'utf8') }
  } catch {
    return null
  }
}
