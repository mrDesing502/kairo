import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runClaude, type ClaudeOptions, type QueryFn } from './runner.js'

const base: ClaudeOptions = { prompt: 'PROMPT-SECRETO', system: 's', tools: null, signal: new AbortController().signal }

const init = (apiKeySource = 'none') => ({ type: 'system', subtype: 'init', apiKeySource })
const result = (extra: object = {}) => ({ type: 'result', subtype: 'success', is_error: false, result: 'hola', ...extra })
const failed = (error: string) => ({ type: 'assistant', error })

/** Un `query` que entrega estos mensajes y, como el real, puede lanzar al final. */
function fake(messages: object[], thrown?: Error) {
  const seen: { options?: Options } = {}
  const ask: QueryFn = async function* ({ options }) {
    seen.options = options
    yield* messages as SDKMessage[]
    if (thrown) throw thrown
  }
  return { ask, seen }
}

afterEach(() => vi.unstubAllEnvs())

describe('runClaude', () => {
  it('sin herramientas: aislado, sin ajustes del disco y negando cualquier uso', async () => {
    const { ask, seen } = fake([init(), result()])
    expect(await runClaude(base, ask)).toEqual({ ok: true, text: 'hola' })
    expect(seen.options).toMatchObject({
      tools: [],
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
      permissionMode: 'dontAsk',
      maxTurns: 4,
      systemPrompt: 's',
    })
    expect(seen.options?.cwd).not.toBe(process.cwd())
    const hook = seen.options?.hooks?.PreToolUse?.[0]?.hooks[0]
    const decide = (tool_name: string) =>
      hook?.({ hook_event_name: 'PreToolUse', tool_name } as never, undefined, { signal: base.signal })
    expect(await decide('Read')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    expect(await decide('StructuredOutput')).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
  })

  it('el proceso hijo no recibe claves que cobren por API ni secretos de Kairo', async () => {
    const blocked = ['ANTHROPIC_API_KEY', 'Anthropic_Base_Url', 'CLAUDE_CODE_USE_BEDROCK', 'N8N_TOKEN', 'supabase_url', 'OTEL_LOG_USER_PROMPTS']
    for (const name of blocked) vi.stubEnv(name, 'x')
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'plan')
    const { ask, seen } = fake([result()])
    await runClaude(base, ask)
    const env = seen.options?.env ?? {}
    expect(Object.keys(env).filter((name) => blocked.includes(name))).toEqual([])
    expect(env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'plan', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' })
    expect(Object.keys(env).some((name) => name.toUpperCase() === 'PATH')).toBe(true)
    expect(process.env.ANTHROPIC_API_KEY).toBe('x')
  })

  it('con esquema devuelve los datos validados y solo admite la salida estructurada', async () => {
    const schema = z.object({ n: z.int() })
    const good = fake([result({ structured_output: { n: 1 } })])
    expect(await runClaude({ ...base, schema }, good.ask)).toMatchObject({ ok: true, data: { n: 1 } })
    expect(good.seen.options?.outputFormat).toMatchObject({ type: 'json_schema', schema: { type: 'object' } })
    expect(good.seen.options?.outputFormat?.schema.$schema).toContain('draft-07')
    const hook = good.seen.options?.hooks?.PreToolUse?.[0]?.hooks[0]
    expect(await hook?.({ hook_event_name: 'PreToolUse', tool_name: 'StructuredOutput' } as never, undefined, { signal: base.signal })).toEqual({})

    const bad = fake([result({ structured_output: { n: 'uno' } })])
    expect(await runClaude({ ...base, schema }, bad.ask)).toMatchObject({ ok: false, reason: 'error' })
  })

  it.each<[string, object[], string]>([
    ['límite del plan', [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }, result({ is_error: true })], 'limite'],
    ['error rate_limit', [failed('rate_limit'), result({ is_error: true })], 'limite'],
    ['estado 429', [result({ is_error: true, api_error_status: 429 })], 'limite'],
    ['sin sesión', [failed('authentication_failed'), result({ is_error: true })], 'sin_sesion'],
    ['clave de API', [init('/login managed key'), result()], 'sin_sesion'],
    ['turnos agotados', [{ type: 'result', subtype: 'error_max_turns', is_error: true }], 'error'],
    ['sin resultado', [init()], 'error'],
  ])('%s', async (_name, messages, reason) => {
    const { ask } = fake(messages, new Error('Claude Code returned an error result: PROMPT-SECRETO'))
    const reply = await runClaude(base, ask)
    expect(reply).toMatchObject({ ok: false, reason })
    expect(JSON.stringify(reply)).not.toContain('PROMPT-SECRETO')
  })

  it('cancelar corta aunque el SDK no responda', async () => {
    const controller = new AbortController()
    let inner: AbortSignal | undefined
    const ask: QueryFn = async function* ({ options }) {
      inner = options.abortController?.signal
      await new Promise(() => {})
      yield result() as SDKMessage
    }
    const pending = runClaude({ ...base, signal: controller.signal }, ask)
    controller.abort()
    expect(await pending).toMatchObject({ ok: false, reason: 'cancelado' })
    expect(inner?.aborted).toBe(true)
  })

  it('con permisos propios: decide cada uso, cambia la entrada y niega ante la duda', async () => {
    const authorize = vi.fn((tool: string) => {
      if (tool === 'Read') return { allow: true as const, input: { file_path: 'real' } }
      if (tool === 'Edit') throw new Error('roto')
      return { allow: false as const, reason: 'no' }
    })
    const buscar = { name: 'buscar', description: 'd', input: { texto: z.string() }, run: async () => 'ok' }
    const { ask, seen } = fake([init(), result()])
    await runClaude({ ...base, maxTurns: 60, tools: { builtin: ['Read', 'Edit'], own: [buscar], authorize } }, ask)
    expect(seen.options).toMatchObject({ tools: ['Read', 'Edit'], strictMcpConfig: true, permissionMode: 'dontAsk', maxTurns: 60 })
    expect(Object.keys(seen.options?.mcpServers ?? {})).toEqual(['kairo'])
    expect(seen.options?.allowedTools).toBeUndefined()
    const hook = seen.options?.hooks?.PreToolUse?.[0]?.hooks[0]
    const decide = (tool_name: string) =>
      hook?.({ hook_event_name: 'PreToolUse', tool_name, tool_input: {} } as never, undefined, { signal: base.signal })
    expect(await decide('Read')).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { file_path: 'real' } },
    })
    for (const name of ['Edit', 'Bash']) {
      expect(await decide(name)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } })
    }
  })

  it('ya cancelado, no llama a Claude', async () => {
    const ask = vi.fn<QueryFn>()
    expect(await runClaude({ ...base, signal: AbortSignal.abort() }, ask)).toMatchObject({ reason: 'cancelado' })
    expect(ask).not.toHaveBeenCalled()
  })
})
