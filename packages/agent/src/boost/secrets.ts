/** Un aviso antes de guardar, no una garantía: reconoce las formas habituales de un secreto. */
import { plain } from './search.js'

const KNOWN = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_live_[A-Za-z0-9]{10,}|sb_secret_[A-Za-z0-9_-]{10,})/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{30,})/,
  /\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[abprs]-[A-Za-z0-9-]{10,})/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\bbearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  // Usuario y contraseña dentro de una dirección.
  /:\/\/[^\s/:@]+:[^\s/@]+@/,
]

// «contraseña del wifi: …», «token = …», «el pin es …».
const NAMED =
  /(?<![a-z])(?<name>contrasena|password|passwd|token|secret|secreto|api[ _-]?key|pin|clave)s?(?:[ _](?:de|del|para)(?: (?:la|el|mi))? [a-z0-9]+)?\s*(?<mark>[:=]|\bes\b:?)?\s*["'«“]?(?<value>[^\s"'»”]+)/g

/** Con cifras o signos de contraseña: «importante» no lo es. */
const LOOKS_VALUE = /\d|[!@#$%^&*_+=~|]/

export function looksSecret(text: string): boolean {
  if (KNOWN.some((pattern) => pattern.test(text))) return true
  return [...plain(text).matchAll(NAMED)].some(({ groups }) => {
    const { name = '', mark = '', value = '' } = groups ?? {}
    const word = value.replace(/[.,;:!?)]+$/, '')
    if (word.length < 3) return false
    // «clave» y «secreto» también son palabras corrientes: «la clave: constancia».
    const assigned = (mark === ':' || mark === '=') && name !== 'clave' && name !== 'secreto'
    return assigned || (word.length >= 4 && LOOKS_VALUE.test(word))
  })
}
