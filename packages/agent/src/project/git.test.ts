import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createGit, GitError, type Git } from './git.js'
import { headCommit } from './project.js'

let base: string
beforeEach(() => void (base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-git-')))))
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(base, { recursive: true, force: true, maxRetries: 5 })
})

describe('createGit', () => {
  it('no hereda secretos, no descarga objetos a pedido ni abre repositorios desnudos sueltos', async () => {
    for (const name of ['SUPABASE_URL', 'N8N_TOKEN', 'Anthropic_Api_Key']) vi.stubEnv(name, 'x')
    const git = createGit({ cwd: base })
    const env = (await git(null, ['-c', 'alias.ver=!env', 'ver'])).toString('utf8')
    expect(env).toContain('GIT_NO_LAZY_FETCH=1')
    expect(env).not.toMatch(/^(SUPABASE_|N8N_|ANTHROPIC_)/im)
    expect((await git(null, ['config', '--get', 'safe.bareRepository'])).toString('utf8').trim()).toBe('explicit')
  })
})

describe('headCommit', () => {
  it.each(['git version 2.39.5 (Apple Git-154)', 'algo raro'])('con un git antiguo o desconocido (%s), se niega', async (version) => {
    const git: Git = async (_dir, args) => Buffer.from(args[0] === 'version' ? `${version}\n` : `${base}\n`)
    await expect(headCommit(git, base, new AbortController().signal)).rejects.toThrow(/Actualiza git/)
  })

  it('si no se puede listar la configuración del repositorio, se niega', async () => {
    const git: Git = async (_dir, args) => {
      if (args[0] === 'version') return Buffer.from('git version 2.50.1 (Apple Git-155)\n')
      if (args.includes('--show-scope')) throw new GitError('fallo', 128)
      return Buffer.from(args.includes('--show-toplevel') ? `${base}\n` : `${'a'.repeat(40)}\n`)
    }
    await expect(headCommit(git, base, new AbortController().signal)).rejects.toThrow(/configuración/)
  })
})
