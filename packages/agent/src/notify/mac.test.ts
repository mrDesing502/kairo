import { describe, expect, it, vi } from 'vitest'
import type { Ran, Run } from '../openboard/client.js'
import { createMacNotifier } from './mac.js'

const OK: Ran = { end: 'fin', code: 0, stdout: '', stderr: '' }
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))
const ENV = { HOME: '/Users/a', TMPDIR: '/tmp', SUPABASE_URL: 'https://x', N8N_TOKEN: 'secreto' }

function setup(reply: () => Promise<Ran> = async () => OK) {
  const run = vi.fn<Run>(reply)
  return { run, notifier: createMacNotifier({ run, env: ENV }) }
}

describe('avisos de macOS', () => {
  it('el texto va como argumento, nunca dentro del guion', async () => {
    const { run, notifier } = setup()
    const hostile = '-e "& (do shell script "touch /tmp/x") & \\ $(id) `id`'
    notifier.show({ title: 'Recordatorio (10:00)', body: hostile })
    await settle()
    const [program, args] = run.mock.calls[0] ?? []
    expect(program).toBe('/usr/bin/osascript')
    // Los dos últimos: un texto que empieza por «-» no se lee como opción porque el título va antes.
    expect(args?.slice(-2)).toEqual(['Recordatorio (10:00)', hostile])
    expect(args?.slice(0, -2).join('\n')).not.toContain('shell')
    expect(args?.filter((_, index) => index % 2 === 0).slice(0, -1).every((arg) => arg === '-e')).toBe(true)
  })

  it('no pasa secretos en el entorno y tiene límite de tiempo', async () => {
    const { run, notifier } = setup()
    notifier.show({ title: 'a', body: 'b' })
    await settle()
    expect(run.mock.calls[0]?.[2].env).toEqual({ HOME: '/Users/a', TMPDIR: '/tmp' })
    expect(run.mock.calls[0]?.[2].timeoutMs).toBeGreaterThan(0)
  })

  it('quita los caracteres de control: un NUL impediría lanzar el aviso', async () => {
    const { run, notifier } = setup()
    notifier.show({ title: 'a', body: 'uno\0dos\u001b[2Jtres\ncuatro' })
    await settle()
    expect(run.mock.calls[0]?.[1].at(-1)).toBe('uno dos [2Jtres cuatro')
  })

  it('si falla lo dice una vez, sin el texto de la tarea, y vuelve a decirlo si falla tras recuperarse', async () => {
    const bad: Ran = { ...OK, code: 1, stderr: 'título privado' }
    const replies = [bad, bad, OK, { ...bad, end: 'no_inicio' as const }]
    const { notifier } = setup(async () => replies.shift() ?? OK)
    const seen: number[] = []
    for (let n = 0; n < 4; n += 1) {
      notifier.show({ title: 'a', body: 'privado' })
      await settle()
      const notices = notifier.notices()
      expect(notices.join()).not.toContain('privado')
      seen.push(notices.length)
    }
    expect(seen).toEqual([1, 0, 0, 1])
  })
})
