import { ESLint } from 'eslint'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) })

async function rules(code, filePath = 'packages/core/src/sonda.ts') {
  const [result] = await eslint.lintText(code, { filePath })
  return (result?.messages ?? []).map((m) => m.ruleId)
}

describe('ESLint protege packages/core', () => {
  it.each(['node:fs', 'node:fs/promises', 'fs', 'path', 'electron', 'electron/main', 'react-native', 'react-native/Libraries/x'])(
    'prohíbe importar %s',
    async (source) => {
      expect(await rules(`import * as m from '${source}'\nexport const x = m\n`)).toContain('no-restricted-imports')
      expect(await rules(`export * from '${source}'\n`)).toContain('no-restricted-imports')
    },
  )

  it('prohíbe importaciones dinámicas y tipos importados desde fuera', async () => {
    expect(await rules("export const x = () => import('node:fs')\n")).toContain('no-restricted-syntax')
    expect(await rules("export type X = import('node:fs').Stats\n")).toContain('no-restricted-syntax')
  })

  it('prohíbe any', async () => {
    expect(await rules('export const x: any = 1\n')).toContain('@typescript-eslint/no-explicit-any')
  })

  it('permite zod y archivos propios', async () => {
    expect(await rules("import { z } from 'zod'\nimport { y } from './y.js'\nexport const x = [z, y]\n")).toEqual([])
  })
})
