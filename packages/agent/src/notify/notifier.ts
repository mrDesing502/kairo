/** Lo común de los avisos del sistema: lanzar un programa sin esperar y contar los fallos una vez. */
import { runProcess, type Run } from '../openboard/client.js'

const TIMEOUT_MS = 10_000

export type Notice = { title: string; body: string }

export interface Notifier {
  /** No espera a que se muestre. */
  show(notice: Notice): void
  /** Los fallos desde la última vez. */
  notices(): string[]
}

export type NotifierOptions = { env?: Record<string, string | undefined>; run?: Run }

export const clean = (text: string) => text.replace(/\p{Cc}/gu, ' ')

export abstract class ProcessNotifier implements Notifier {
  private readonly program: string
  private readonly failed: string
  private readonly run: Run
  private readonly passed: Record<string, string>
  private failing = false
  private readonly pending: string[] = []

  constructor(
    { program, passedEnv, failed }: {
      program: string
      /** Lo único del entorno que recibe el programa: ningún secreto de Kairo. */
      passedEnv: string[]
      failed: string
    },
    { env = process.env, run = runProcess }: NotifierOptions,
  ) {
    this.program = program
    this.failed = failed
    this.run = run
    this.passed = Object.fromEntries(
      passedEnv.flatMap((name) => (env[name] === undefined ? [] : [[name, env[name]]])),
    ) as Record<string, string>
  }

  protected abstract command(notice: Notice): { args: string[]; input?: string }

  private async send(notice: Notice) {
    const { args, input } = this.command(notice)
    const { end, code } = await this.run(this.program, args, { env: this.passed, timeoutMs: TIMEOUT_MS, input })
    const ok = end === 'fin' && code === 0
    if (!ok && !this.failing) this.pending.push(this.failed)
    this.failing = !ok
  }

  show(notice: Notice): void {
    void this.send(notice)
  }

  notices(): string[] {
    return this.pending.splice(0)
  }
}
