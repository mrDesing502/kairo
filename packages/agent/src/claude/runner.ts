import { query, type HookCallback, type Options, type SDKAssistantMessageError, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z, type ZodType } from 'zod'

/** Las herramientas propias de Claude Code que se permiten. La tarea 11 añadirá las suyas y sus permisos. */
export type ToolSet = { builtin: readonly string[] }

export type ClaudeResult =
  | { ok: true; text: string; data?: unknown }
  | { ok: false; reason: 'limite' | 'sin_sesion' | 'cancelado' | 'error'; detail: string }

export type ClaudeOptions = {
  prompt: string
  system: string
  /** `null`: ninguna herramienta. */
  tools: ToolSet | null
  schema?: ZodType
  cwd?: string
  signal: AbortSignal
  model?: string
}

export type QueryFn = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>

type Failure = Extract<ClaudeResult, { ok: false }>

const MAX_TURNS = 4

/** Lo que cobra por API, cambia de proveedor, lleva secretos de Kairo o sacaría los textos por telemetría. */
const BLOCKED_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|N8N_|SUPABASE_|OTEL_)/i

// `settingSources: []` no apaga la memoria automática ni los conectores de claude.ai.
const ISOLATION = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
}

// El detalle es siempre nuestro: los mensajes del SDK podrían repetir lo que se mandó.
const failure = (reason: Failure['reason'], detail: string): Failure => ({ ok: false, reason, detail })
const cancelled = () => failure('cancelado', 'Se canceló antes de terminar.')

function childEnv(): Record<string, string | undefined> {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !BLOCKED_ENV.test(name))), ...ISOLATION }
}

/** Carpeta vacía propia: sin archivos ni CLAUDE.md que leer. */
function emptyFolder(): string {
  const folder = join(tmpdir(), 'kairo-claude')
  mkdirSync(folder, { recursive: true })
  return folder
}

/** Se ejecuta en cada uso de herramienta, antes de cualquier otro permiso. */
function guard(allowed: Set<string>): HookCallback {
  return async (input) =>
    input.hook_event_name !== 'PreToolUse' || allowed.has(input.tool_name)
      ? {}
      : {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: 'Esta herramienta no está permitida en Kairo.',
          },
        }
}

async function attempt(opts: ClaudeOptions, ask: QueryFn, abortController: AbortController): Promise<ClaudeResult> {
  const { prompt, system, tools, schema, model } = opts
  let limited = false
  let apiError: SDKAssistantMessageError | undefined
  let outcome: Extract<SDKMessage, { type: 'result' }> | undefined
  try {
    const builtin = [...(tools?.builtin ?? [])]
    // Con esquema, Claude Code responde llamando a su herramienta `StructuredOutput`.
    const allowed = new Set([...builtin, ...(schema ? ['StructuredOutput'] : [])])
    const options: Options = {
      model,
      systemPrompt: system,
      tools: builtin,
      mcpServers: {},
      strictMcpConfig: true,
      settingSources: [],
      persistSession: false,
      // Sin esto podría arrancar en modo automático, que aprueba herramientas solo.
      permissionMode: 'dontAsk',
      hooks: { PreToolUse: [{ hooks: [guard(allowed)] }] },
      maxTurns: MAX_TURNS,
      cwd: opts.cwd ?? emptyFolder(),
      env: childEnv(),
      abortController,
      // Con título propio no gasta otra llamada en inventar uno a partir del texto.
      title: 'Kairo',
      // El validador del SDK es de JSON Schema draft-07.
      outputFormat: schema && { type: 'json_schema', schema: z.toJSONSchema(schema, { target: 'draft-7' }) },
    }
    for await (const message of ask({ prompt, options })) {
      // Una clave guardada en Claude Code cobraría por API aunque el entorno vaya limpio.
      if (message.type === 'system' && message.subtype === 'init' && message.apiKeySource !== 'none') {
        abortController.abort()
        return failure('sin_sesion', 'Claude Code usa una clave de API. Entra con tu plan de Claude (/login).')
      }
      if (message.type === 'rate_limit_event' && message.rate_limit_info.status === 'rejected') limited = true
      if (message.type === 'assistant' && message.error) apiError = message.error
      if (message.type === 'result') outcome = message
    }
  } catch {
    // Tras un resultado de error el SDK además lanza: decide lo que ya se recibió.
  }

  if (outcome?.subtype === 'success' && !outcome.is_error) {
    if (!schema) return { ok: true, text: outcome.result }
    const data = schema.safeParse(outcome.structured_output)
    if (!data.success) return failure('error', 'Claude respondió con una forma inesperada.')
    return { ok: true, text: outcome.result, data: data.data }
  }

  const status = outcome?.subtype === 'success' ? outcome.api_error_status : undefined
  if (limited || apiError === 'rate_limit' || apiError === 'billing_error' || status === 429) {
    return failure('limite', 'Claude llegó a su límite de uso.')
  }
  if (apiError === 'authentication_failed' || apiError === 'oauth_org_not_allowed' || status === 401) {
    return failure('sin_sesion', 'Claude Code no tiene sesión en este equipo. Ejecuta «claude» y entra.')
  }
  const code = apiError ?? (outcome && outcome.subtype !== 'success' ? outcome.subtype : 'sin resultado')
  return failure('error', `Claude no pudo responder (${code}).`)
}

/** Un pedido a Claude con el plan de este equipo. Nunca lanza. */
export async function runClaude(opts: ClaudeOptions, ask: QueryFn = query): Promise<ClaudeResult> {
  const { signal } = opts
  if (signal.aborted) return cancelled()
  const controller = new AbortController()
  let onAbort = () => {}
  // No se espera a que el SDK se entere: quien cancela sigue de inmediato.
  const aborted = new Promise<ClaudeResult>((resolve) => {
    onAbort = () => {
      controller.abort()
      resolve(cancelled())
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([attempt(opts, ask, controller), aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
