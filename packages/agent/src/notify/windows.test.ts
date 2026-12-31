import { describe, expect, it, vi } from 'vitest'
import type { Ran, Run } from '../openboard/client.js'
import { createWindowsNotifier } from './windows.js'

const OK: Ran = { end: 'fin', code: 0, stdout: '', stderr: '' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const ENV = { SystemRoot: 'D:\\Win', TEMP: 'D:\\t', SUPABASE_URL: 'https://x', N8N_TOKEN: 'secreto' }

async function sent(notice: { title: string; body: string }) {
  const run = vi.fn<Run>(async () => OK)
  createWindowsNotifier({ run, env: ENV }).show(notice)
  await settle()
  const [program = '', args = [], options] = run.mock.calls[0] ?? []
  const input = JSON.parse(Buffer.from(options?.input ?? '', 'base64').toString('utf8')) as typeof notice
  return { program, args, options, input }
}

describe('avisos de Windows', () => {
  it('el texto va por la entrada estándar, nunca en el guion ni en los argumentos', async () => {
    const hostile = `'; Start-Process calc; $(calc) \`id\` "</text><action/>" ñ 🎉`
    const plain = await sent({ title: 'a', body: 'b' })
    const { program, args, input } = await sent({ title: 'Recordatorio (10:00)', body: hostile })
    expect(program).toBe('D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(args).toEqual(plain.args)
    expect(input).toEqual({ title: 'Recordatorio (10:00)', body: hostile })
  })

  it('no pasa secretos en el entorno y tiene límite de tiempo', async () => {
    const { options } = await sent({ title: 'a', body: 'b' })
    expect(options?.env).toEqual({ SystemRoot: 'D:\\Win', TEMP: 'D:\\t' })
    expect(options?.timeoutMs).toBeGreaterThan(0)
  })

  it('quita lo que XML no admite y recorta sin partir un emoji', async () => {
    expect((await sent({ title: 'a', body: 'uno\0dos\ntres\uFFFFcuatro\uD83C' })).input.body).toBe('uno dos tres cuatro\uFFFD')
    const { body } = (await sent({ title: 'a', body: '🎉'.repeat(400) })).input
    expect(body).toBe(`${'🎉'.repeat(299)}…`)
  })

  it('si Windows los tiene apagados lo dice una vez, sin el texto de la tarea', async () => {
    const notifier = createWindowsNotifier({ run: async () => ({ ...OK, code: 3 }), env: ENV })
    const seen: string[][] = []
    for (let n = 0; n < 2; n += 1) {
      notifier.show({ title: 'a', body: 'privado' })
      await settle()
      seen.push(notifier.notices())
    }
    expect(seen.map((notices) => notices.length)).toEqual([1, 0])
    expect(seen.join()).toContain('Notificaciones')
    expect(seen.join()).not.toContain('privado')
  })
})
