/** El comando de `/ejecutar`, separado sin intérprete de consola. */

export type CommandError = 'sin_comando' | 'comillas_sin_cerrar' | 'salto_de_linea' | 'operador_de_consola'

export type SplitCommand = { ok: true; args: string[] } | { ok: false; reason: CommandError }

/** No hay consola: fuera de comillas no significarían lo que la persona espera. */
const SHELL = '|&;<>`'

/**
 * Espacios y comillas simples o dobles. La barra invertida es literal (rutas de Windows);
 * `$VAR`, `%VAR%` y `*` pasan tal cual.
 */
export function splitCommand(command: string): SplitCommand {
  if (/[\r\n\u2028\u2029]/.test(command)) return { ok: false, reason: 'salto_de_linea' }
  const args: string[] = []
  let current: string | null = null
  let quote = ''
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = ''
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      current ??= ''
    } else if (char === ' ' || char === '\t') {
      if (current !== null) args.push(current)
      current = null
    } else if (SHELL.includes(char)) {
      return { ok: false, reason: 'operador_de_consola' }
    } else {
      current = (current ?? '') + char
    }
  }
  if (quote) return { ok: false, reason: 'comillas_sin_cerrar' }
  if (current !== null) args.push(current)
  return args[0] ? { ok: true, args } : { ok: false, reason: 'sin_comando' }
}
