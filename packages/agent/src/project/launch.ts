/** Lanza un programa sin consola, con la salida acotada y sin dejar vivo el árbol al cortarlo. */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'

export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024
/** Lo que se espera a que se cierren las salidas: un nieto puede dejarlas abiertas. */
const CLOSE_WAIT = 1000
/** Lo que se espera a que muera lo que se mató; el ejecutor da 10 segundos. */
const KILL_WAIT = 5000

export type Finished = {
  reason: 'fin' | 'tiempo' | 'abortado' | 'no_inicio'
  code: number | null
  output: Buffer
  /** Se perdió el comienzo de la salida. */
  cut: boolean
}

export type Launch = {
  program: string
  args: string[]
  cwd: string
  env: Record<string, string | undefined>
  signal: AbortSignal
  timeoutMs: number
}

const windows = process.platform === 'win32'

function killTree(child: ChildProcess): Promise<void> {
  const { pid } = child
  if (pid === undefined) return Promise.resolve()
  if (!windows) {
    try {
      // Su propio grupo: caen también los nietos.
      process.kill(-pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
    return Promise.resolve()
  }
  // Por ruta absoluta: ni el PATH ni la carpeta actual deciden qué `taskkill` corre.
  const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  return new Promise((resolve) => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: KILL_WAIT }, (error) => {
      if (error) child.kill()
      resolve()
    })
  })
}

export function launch({ program, args, cwd, env, signal, timeoutMs }: Launch): Promise<Finished> {
  const failed: Finished = { reason: 'no_inicio', code: null, output: Buffer.alloc(0), cut: false }
  return new Promise((resolve) => {
    let child: ChildProcess
    try {
      child = spawn(program, args, {
        cwd, env, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !windows,
      })
    } catch {
      return resolve(failed)
    }

    const chunks: Buffer[] = []
    let size = 0
    let cut = false
    let reason: Finished['reason'] = 'fin'
    let code: number | null = null
    let exited = false
    let done = false
    let wait: NodeJS.Timeout | undefined
    let killed = Promise.resolve()

    const keep = (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      while (size - (chunks[0]?.length ?? 0) >= MAX_OUTPUT_BYTES) {
        size -= chunks.shift()?.length ?? 0
        cut = true
      }
    }
    const stop = (why: 'tiempo' | 'abortado') => {
      if (exited || reason !== 'fin') return
      reason = why
      killed = killTree(child)
      wait = setTimeout(finish, KILL_WAIT)
    }
    const abort = () => stop('abortado')
    const limit = setTimeout(() => stop('tiempo'), timeoutMs)

    function finish() {
      if (done) return
      done = true
      clearTimeout(limit)
      clearTimeout(wait)
      signal.removeEventListener('abort', abort)
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.unref()
      let output = Buffer.concat(chunks)
      if (output.length > MAX_OUTPUT_BYTES) {
        output = output.subarray(output.length - MAX_OUTPUT_BYTES)
        cut = true
      }
      void killed.then(() => resolve({ reason, code, output, cut }))
    }

    child.stdout?.on('data', keep)
    child.stderr?.on('data', keep)
    child.on('error', () => {
      if (child.pid !== undefined) return
      reason = 'no_inicio'
      finish()
    })
    child.on('exit', (status) => {
      exited = true
      code = status
      clearTimeout(limit)
      clearTimeout(wait)
      wait = setTimeout(finish, CLOSE_WAIT)
    })
    child.on('close', finish)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
