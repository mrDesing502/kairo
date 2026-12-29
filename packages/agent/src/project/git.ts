import { execFile } from 'node:child_process'
import { devNull } from 'node:os'

export type GitOptions = {
  signal?: AbortSignal
  /** Se entrega por la entrada estándar (un diff). */
  input?: string
  maxBytes?: number
}

export type Git = (dir: string | null, args: string[], options?: GitOptions) => Promise<Buffer>

export class GitError extends Error {
  constructor(
    readonly reason: 'fallo' | 'salida' | 'sin_git',
    /** El código con que terminó git, si llegó a terminar. */
    readonly status: number | null = null,
  ) {
    // El mensaje de git puede repetir contenido del proyecto: no se guarda.
    super('git no pudo completar la operación.')
  }
}

const MAX_BYTES = 8 * 1024 * 1024

/** Las `GIT_*` desvían a git, y los secretos de Kairo no tienen por qué llegar a lo que git lance. */
const BLOCKED_ENV = /^(GIT_|SUPABASE_|N8N_|ANTHROPIC_)/i

/**
 * git sin intérprete ni variables `GIT_*` heredadas. Se lanza desde `cwd`, una carpeta propia:
 * Windows busca el ejecutable también en la carpeta actual, y la del proyecto es ajena.
 */
export function createGit({ cwd, env = {} }: { cwd: string; env?: Record<string, string> }): Git {
  return (dir, args, { signal, input, maxBytes = MAX_BYTES } = {}) => {
    const inherited = Object.entries(process.env).filter(([name]) => !BLOCKED_ENV.test(name))
    const full = [
      ...(dir === null ? [] : ['-C', dir]),
      ...[
        'core.hooksPath=' + devNull,
        'core.fsmonitor=false',
        'core.quotePath=false',
        'submodule.recurse=false',
        'safe.bareRepository=explicit',
        // El repositorio no puede cambiar la historia que se lee.
        'core.useReplaceRefs=false',
        'core.commitGraph=false',
      ].flatMap((each) => ['-c', each]),
      ...args,
    ]
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        full,
        {
          cwd,
          env: {
            ...Object.fromEntries(inherited),
            GIT_TERMINAL_PROMPT: '0',
            GIT_OPTIONAL_LOCKS: '0',
            GIT_LFS_SKIP_SMUDGE: '1',
            // Un clon parcial no debe salir a la red a buscar objetos.
            GIT_NO_LAZY_FETCH: '1',
            GIT_NO_REPLACE_OBJECTS: '1',
            ...env,
          },
          shell: false,
          windowsHide: true,
          signal,
          maxBuffer: maxBytes,
          encoding: 'buffer',
        },
        (error, stdout) => {
          if (!error) return resolve(stdout)
          const code = (error as NodeJS.ErrnoException).code
          const reason = code === 'ENOENT' ? 'sin_git' : code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'salida' : 'fallo'
          const status: unknown = error.code
          reject(new GitError(reason, typeof status === 'number' ? status : null))
        },
      )
      // git puede terminar antes de leer toda la entrada.
      child.stdin?.on('error', () => {})
      child.stdin?.end(input)
    })
  }
}
