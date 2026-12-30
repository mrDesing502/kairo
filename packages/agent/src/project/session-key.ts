/**
 * La clave de sesión: cinco palabras al azar que este equipo muestra al entrar y con las que, desde otro, se
 * aprueban los cambios de Claude que se aplican aquí. Vive solo en memoria: al salir de Kairo deja de valer.
 */
import { randomInt } from 'node:crypto'
import { deriveKey, MAX_FAILURES, proofFor, proofMatches, type CommandApproval } from './command-approval.js'
import { refuse } from './refused.js'

export const SESSION_WORDS = 5

// Distintas de las de la clave de comandos: una prueba de una no sirve para la otra.
const SALT = 'kairo:clave-sesion:v1'
const DOMAIN = 'kairo:aprobar-cambio:v1'

/** 256: cinco palabras son 40 bits, más el coste de scrypt. Sin tildes ni ñ, para escribirlas en cualquier teclado. */
export const WORDS: readonly string[] = [
  'abeja', 'abrigo', 'abrazo', 'aceite', 'acero', 'actor', 'agua', 'aguja', 'ala', 'alambre', 'aldea', 'alga',
  'almeja', 'altura', 'amigo', 'ancla', 'anillo', 'antena', 'apio', 'arado', 'arbusto', 'arco', 'arena', 'arete',
  'arpa', 'arroz', 'atlas', 'aula', 'avena', 'aviso', 'azul', 'baile', 'balde', 'ballena', 'banco', 'banda', 'barco',
  'barro', 'bazar', 'beca', 'bingo', 'blanco', 'blusa', 'boca', 'boda', 'bodega', 'boina', 'boleto', 'bolsa', 'bonito',
  'bosque', 'bota', 'bote', 'botella', 'brazo', 'brisa', 'broche', 'bronce', 'bruma', 'bueno', 'burro', 'butaca',
  'caballo', 'cabra', 'cacao', 'cactus', 'cadena', 'caja', 'calle', 'calma', 'cama', 'camino', 'campana', 'campo',
  'canal', 'canasta', 'canela', 'canoa', 'canto', 'capa', 'carne', 'carpa', 'carta', 'casa', 'casco', 'castillo',
  'cebra', 'ceja', 'cena', 'cepillo', 'cerca', 'cereza', 'cerro', 'chaleco', 'chicle', 'chispa', 'choza', 'cielo',
  'cifra', 'cima', 'cine', 'cinta', 'circo', 'ciruela', 'cisne', 'ciudad', 'clavel', 'clavo', 'clima', 'cobre',
  'coche', 'cocina', 'coco', 'codo', 'cofre', 'cohete', 'colina', 'collar', 'colmena', 'color', 'columna', 'comedor',
  'cometa', 'comida', 'copa', 'copia', 'coral', 'corcho', 'cordero', 'corona', 'corral', 'correo', 'cortina',
  'cosecha', 'costa', 'crema', 'cromo', 'cuaderno', 'cuadro', 'cuarzo', 'cuatro', 'cubo', 'cuchara', 'cuello',
  'cuenco', 'cuento', 'cuerda', 'cuero', 'cueva', 'cuna', 'curva', 'danza', 'dado', 'dedal', 'dedo', 'delta', 'diente',
  'dibujo', 'dinero', 'disco', 'doble', 'doce', 'dulce', 'duna', 'durazno', 'eco', 'edad', 'enero', 'espejo', 'espiga',
  'espuma', 'estufa', 'faro', 'farol', 'feria', 'fideo', 'fiesta', 'figura', 'fila', 'filtro', 'finca', 'firma',
  'flauta', 'flecha', 'flor', 'foca', 'fogata', 'foco', 'folio', 'fondo', 'forma', 'fresa', 'frijol', 'fruta', 'fuego',
  'fuente', 'fuerte', 'gacela', 'gafas', 'galleta', 'gallo', 'gancho', 'ganso', 'garza', 'gato', 'gaviota', 'gema',
  'girasol', 'globo', 'golfo', 'goma', 'gorra', 'gota', 'grano', 'grillo', 'gris', 'grulla', 'guante', 'guinda',
  'guiso', 'gusto', 'haba', 'hacha', 'hada', 'harina', 'hebra', 'helado', 'heno', 'hielo', 'hierba', 'hierro', 'higo',
  'hilo', 'hoguera', 'hoja', 'hongo', 'horno', 'hoyo', 'hueso', 'huerta', 'humo', 'idea', 'iglesia', 'imagen', 'isla',
  'jaguar', 'jarabe', 'jarra', 'jaula', 'jefe', 'jinete', 'joya', 'juego', 'jugo', 'junco', 'junio',
]

const KNOWN = new Set(WORDS)

// Como se escriba: mayúsculas, tildes, guiones o espacios de más.
const wordsOf = (typed: string) =>
  typed.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[\s\p{Pd}]+/u).filter(Boolean)

/**
 * Por qué lo escrito no puede ser una clave de sesión. Exigir palabras de la lista evita mandar una prueba de otra
 * cosa, como la clave de comandos, con la que se podría adivinar sin conexión; y una errata no gasta un intento.
 */
export function sessionPhraseProblem(typed: string): 'cantidad' | 'desconocida' | null {
  const words = wordsOf(typed)
  if (words.length !== SESSION_WORDS) return 'cantidad'
  return words.every((word) => KNOWN.has(word)) ? null : 'desconocida'
}

/** La clave tal como se deriva. `null` si no son cinco palabras de la lista. */
export function normalizeSessionPhrase(typed: string): string | null {
  return sessionPhraseProblem(typed) ? null : wordsOf(typed).join(' ')
}

export async function deriveSessionKey(typed: string): Promise<Buffer | null> {
  const phrase = normalizeSessionPhrase(typed)
  return phrase === null ? null : deriveKey(phrase, SALT)
}

/** Lo que se manda a la nube al aprobar un cambio desde otro equipo: solo sirve para esa aprobación. */
export const sessionProof = (key: Buffer, approval: CommandApproval): string => proofFor(key, DOMAIN, approval)

export type SessionKey = {
  /** Solo para mostrarla en la pantalla de este equipo. */
  phrase: string
  /** Se niega si la prueba no es de esta clave para esa aprobación. */
  requireProof(approval: CommandApproval, proof: string): Promise<void>
}

/** Una por proceso. */
export function createSessionKey(): SessionKey {
  const phrase = Array.from({ length: SESSION_WORDS }, () => WORDS[randomInt(WORDS.length)]).join(' ')
  /** Las aprobaciones con una prueba mala. */
  const failed = new Set<string>()
  let derived: Promise<Buffer> | null = null

  return {
    phrase,
    async requireProof(approval, proof) {
      const key = await (derived ??= deriveKey(phrase, SALT))
      if (failed.size >= MAX_FAILURES) {
        refuse('La clave de sesión está bloqueada por demasiados intentos: no toqué nada. Reinicia Kairo en este equipo y vuelve a pedirlo.')
      }
      // Una aprobación que ya falló no vuelve a probarse ni a contar.
      if (!failed.has(approval.approvalId) && proofMatches(key, DOMAIN, approval, proof)) return
      failed.add(approval.approvalId)
      refuse('La clave de sesión no coincide (si Kairo se reinició, la clave cambió): no toqué nada. Vuelve a pedirlo.')
    },
  }
}
