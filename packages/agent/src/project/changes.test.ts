import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyPatch, patchFiles } from './changes.js'
import { createGit, type Git } from './git.js'
import type { Checker } from '../policy/access.js'
import { checkPath } from '../policy/path-guard.js'

let base: string
let project: string
let env: Record<string, string>
const signal = new AbortController().signal

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-diff-')))
  project = join(base, 'juguete')
  mkdirSync(project)
  env = { GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' }
  writeFileSync(join(base, 'gitconfig'), '[user]\n name = P\n email = p@example.com\n')
  const git = (...args: string[]) => execFileSync('git', ['-C', project, ...args], { env: { ...process.env, ...env } })
  git('init', '-q')
  writeFileSync(join(project, 'a.txt'), 'uno\n')
  writeFileSync(join(project, '.env'), 'CLAVE=1\n')
  git('add', '-A', '-f')
  git('commit', '-q', '-m', 'i')
})
afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

const git = () => createGit({ cwd: base, env })
const check: Checker = (path, mode) => checkPath(path, mode, [project])
const files = (diff: string) => patchFiles(git(), project, diff, check, signal)

const added = (path: string) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`
const moved = (from: string, to: string, before: string) =>
  `diff --git a/${from} b/${to}\n--- a/${from}\n+++ b/${to}\n@@ -1 +1 @@\n-${before}\n+x\n`

describe('patchFiles', () => {
  it.each<[string, string]>([
    ['el nombre viejo es un .env', moved('.env', 'notas.txt', 'CLAVE=1')],
    ['solo la línea --- lo nombra', `diff --git a/notas.txt b/notas.txt\n--- a/.env\n+++ b/notas.txt\n@@ -1 +1 @@\n-CLAVE=1\n+x\n`],
    ['dos parches que intercambian nombres permitidos', moved('a.txt', 'b.txt', 'uno') + moved('.env', 'a.txt', 'CLAVE=1')],
  ])('renombrado encubierto, sin «rename» (%s): se rechaza', async (_name, diff) => {
    await expect(files(diff)).rejects.toThrow(/no es válido|No se puede escribir|renombra/)
  })

  it('varios archivos a la vez, con nuevo y borrado, siguen valiendo', async () => {
    const diff =
      moved('a.txt', 'a.txt', 'uno') + added('z.txt') + added('con espacio.txt')
    expect(await files(diff)).toEqual(['a.txt', 'z.txt', 'con espacio.txt'])
  })

  it('vale igual si git no invierte el orden con -R', async () => {
    const real = git()
    const old: Git = async (dir, args, options) => {
      const out = await real(dir, args, options)
      if (!args.includes('-R')) return out
      return Buffer.from(out.toString('utf8').split('\0').filter(Boolean).reverse().map((line) => `${line}\0`).join(''))
    }
    const diff = moved('a.txt', 'a.txt', 'uno') + added('z.txt')
    expect(await patchFiles(old, project, diff, check, signal)).toEqual(['a.txt', 'z.txt'])
  })

  it('un tabulador en el nombre no recorta la ruta que se comprueba', async () => {
    const diff = 'diff --git "a/ok\\t.env" "b/ok\\t.env"\nnew file mode 100644\n--- /dev/null\n+++ "b/ok\\t.env"\n@@ -0,0 +1 @@\n+x\n'
    await expect(files(diff)).rejects.toThrow(/No se puede escribir en «ok\t\.env»/)
  })
})

describe('applyPatch', () => {
  const diff = Array.from({ length: 40 }, (_, n) => added(`nuevo-${n}.txt`)).join('')
  const created = () => readdirSync(project).filter((name) => name.startsWith('nuevo-')).length

  it('abortar mientras se aplica no lo corta: queda el diff entero', async () => {
    const controller = new AbortController()
    const real = git()
    const aborting: Git = (dir, args, options) => {
      const running = real(dir, args, options)
      controller.abort()
      return running
    }
    await applyPatch(aborting, project, diff, controller.signal)
    expect(created()).toBe(40)
    expect(readFileSync(join(project, 'nuevo-39.txt'), 'utf8')).toBe('x\n')
  })

  it('ya abortado, no empieza', async () => {
    await expect(applyPatch(git(), project, diff, AbortSignal.abort())).rejects.toThrow()
    expect(existsSync(join(project, 'nuevo-0.txt'))).toBe(false)
  })
})
