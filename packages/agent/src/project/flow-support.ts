/** Lo que el flujo de trabajo pregunta de un proyecto, por los mismos controles que usa el ejecutor. */
import { createAccess } from '../policy/access.js'
import type { PathOptions } from '../policy/path-guard.js'
import type { LocalState } from '../store/sqlite-store.js'
import { findProject } from './project.js'
import { Refused } from './refused.js'
import { describeScripts } from './scripts.js'

type Where = { local: LocalState; dataFolder: string; options?: PathOptions }

/** `null` si `name` no es una carpeta aprobada en este equipo, con la regla de `findProject`. */
async function openProject({ local, dataFolder, options }: Where, name: string) {
  const access = createAccess({ local, dataFolder, options })
  try {
    return { access, project: await findProject(access, name) }
  } catch (error) {
    if (error instanceof Refused) return null
    throw error
  }
}

export const isApprovedProject = async (where: Where, name: string): Promise<boolean> => (await openProject(where, name)) !== null

/** Si su package.json tiene un guion `test`. */
export async function hasTestScript(where: Where, name: string): Promise<boolean> {
  const found = await openProject(where, name)
  if (!found) return false
  const { access, project } = found
  const { guiones } = describeScripts('npm', ['test'], project, await access.checker(project))
  return guiones.some((each) => each.nombre === 'test')
}
