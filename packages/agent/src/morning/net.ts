export const NET_TIMEOUT_MS = 10_000
const MAX_BYTES = 2_000_000

/** Un GET sin nada del usuario: sin redirecciones, con plazo y con tope de tamaño. Lanza si no se puede. */
export async function getText(
  fetcher: typeof fetch,
  url: string,
  timeoutMs = NET_TIMEOUT_MS,
  maxBytes = MAX_BYTES,
): Promise<string> {
  const response = await fetcher(url, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Respuesta no válida')
  }
  return readText(response.body, maxBytes)
}

/** El cuerpo como texto, cortando en cuanto pasa del tope. */
export async function readText(body: NonNullable<Response['body']>, maxBytes = MAX_BYTES): Promise<string> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    bytes += chunk.value.byteLength
    if (bytes > maxBytes) {
      await reader.cancel()
      throw new Error('Respuesta demasiado grande')
    }
    text += decoder.decode(chunk.value, { stream: true })
  }
  return text + decoder.decode()
}
