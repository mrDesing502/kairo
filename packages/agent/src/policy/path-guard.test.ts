import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse, sep } from 'node:path'
import { afterAll, describe, expect, it, type TestContext } from 'vitest'
import { dataDir } from '../config/paths.js'
import { checkPath, checkRoot } from './path-guard.js'

const windows = process.platform === 'win32'
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'kairo-guard-')))
const root = join(base, 'kairo')
const outside = join(base, 'fuera')
const sibling = join(base, 'kairo-otro')

function file(path: string, text = 'x') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

file(join(root, 'dentro.txt'))
file(join(root, 'notas..txt'))
file(join(root, 'Sub', 'archivo.txt'))
file(join(root, '.env'))
file(join(root, '.git', 'config'))
file(join(outside, 'secreto.txt'))
file(join(sibling, 'otro.txt'))
const junction = join(root, 'puerta')
symlinkSync(outside, junction, 'junction')
symlinkSync(join(base, 'no-existe'), join(root, 'rota'), 'junction')

afterAll(() => rmSync(base, { recursive: true, force: true }))

const read = (path: string, roots = [root]) => checkPath(path, 'leer', roots)
const write = (path: string, roots = [root]) => checkPath(path, 'escribir', roots)
const denied = (result: ReturnType<typeof checkPath>) => expect(result).toMatchObject({ allowed: false })
const allowed = (result: ReturnType<typeof checkPath>, real: string) => expect(result).toEqual({ allowed: true, real })

/** En Windows los enlaces a archivos piden permisos que no siempre hay. */
function fileLink(context: TestContext, target: string, path: string) {
  try {
    symlinkSync(target, path, 'file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    context.skip('sin permiso para crear enlaces simbólicos a archivos')
  }
}

describe('checkPath · permitido', () => {
  it('un archivo de dentro', () => {
    allowed(read(join(root, 'dentro.txt')), join(root, 'dentro.txt'))
    allowed(write(join(root, 'Sub', 'archivo.txt')), join(root, 'Sub', 'archivo.txt'))
  })

  it('un archivo nuevo en una subcarpeta nueva', () => {
    const path = join(root, 'nueva', 'mas', 'archivo.md')
    allowed(write(path), path)
    expect(existsSync(join(root, 'nueva'))).toBe(false)
  })

  it('un nombre que contiene «..» sin ser un segmento', () => {
    allowed(read(join(root, 'notas..txt')), join(root, 'notas..txt'))
  })

  it.runIf(windows)('la misma ruta con otras mayúsculas', () => {
    expect(read(join(root, 'dentro.txt').toUpperCase())).toMatchObject({ allowed: true })
    expect(read(join(root, 'dentro.txt'), [root.toUpperCase()])).toMatchObject({ allowed: true })
  })
})

describe('checkPath · rechazado', () => {
  it('sin carpetas aprobadas todo se niega', () => {
    denied(read(join(root, 'dentro.txt'), []))
    denied(read(join(root, 'dentro.txt'), ['relativa', '', join(base, 'no-hay')]))
  })

  it('rutas mal formadas', () => {
    for (const path of [
      '', 'dentro.txt', './dentro.txt', `${root}${sep}a\u0000b`, `${root}${sep}a\nb`,
      '\\\\servidor\\recurso\\a.txt', '//servidor/recurso/a.txt', `\\\\?\\${join(root, 'dentro.txt')}`,
      `\\\\.\\${join(root, 'dentro.txt')}`,
      `${root}${sep}..${sep}kairo${sep}dentro.txt`, `${root}${sep}Sub${sep}..${sep}dentro.txt`,
      join(root, 'CON'), join(root, 'nul.txt'), join(root, 'COM1', 'a.txt'), `${root}${sep}dentro.txt.`,
      `${root}${sep}dentro.txt `, `${root}${sep}Sub.${sep}archivo.txt`,
    ]) {
      denied(read(path))
      denied(write(path))
    }
    denied(read(123 as unknown as string))
  })

  it.runIf(windows)('flujos alternos y rutas sin unidad', () => {
    denied(read(`${join(root, 'dentro.txt')}:oculto`))
    denied(write(`${join(root, 'dentro.txt')}::$DATA`))
    denied(read(join(root, 'dentro.txt').slice(2)))
    denied(read(`${parse(root).root.slice(0, 2)}dentro.txt`))
  })

  it('fuera de la carpeta y en una hermana con el mismo prefijo', () => {
    denied(read(join(outside, 'secreto.txt')))
    denied(read(join(sibling, 'otro.txt')))
    denied(write(join(sibling, 'nuevo.txt')))
  })

  it('una hermana que solo difiere en la forma de una tilde', (context) => {
    const composed = join(base, 'caf\u00e9')
    const decomposed = join(base, 'cafe\u0301')
    file(join(composed, 'a.txt'))
    file(join(decomposed, 'b.txt'))
    if (realpathSync.native(composed) === realpathSync.native(decomposed)) context.skip('el disco no las distingue')
    expect(read(join(composed, 'a.txt'), [composed])).toMatchObject({ allowed: true })
    denied(read(join(decomposed, 'b.txt'), [composed]))
    denied(write(join(decomposed, 'nuevo.txt'), [composed]))
  })

  it('una junction o enlace de carpeta hacia afuera', () => {
    denied(read(join(junction, 'secreto.txt')))
    denied(read(junction))
    denied(write(join(junction, 'nuevo.txt')))
    denied(write(join(junction, 'nueva', 'nuevo.txt')))
  })

  it('un enlace roto', () => {
    denied(read(join(root, 'rota')))
    denied(write(join(root, 'rota', 'nuevo.txt')))
  })

  it('un enlace simbólico a un archivo de afuera', (context) => {
    const link = join(root, 'enlace.txt')
    fileLink(context, join(outside, 'secreto.txt'), link)
    denied(read(link))
    denied(write(link))
  })

  it('un enlace de nombre inocente hacia un .env', (context) => {
    const link = join(root, 'inocente.txt')
    fileLink(context, join(root, '.env'), link)
    denied(read(link))
  })

  it('un ancestro que es un archivo', () => {
    denied(write(join(root, 'dentro.txt', 'nuevo.txt')))
  })

  it('nombres protegidos en cualquier nivel', () => {
    for (const name of [
      '.ssh', '.aws', '.gnupg', '.claude', '.env', '.env.example', '.ENV.local', 'a.pem', 'b.KEY', 'c.pfx', 'd.p12',
      'e.ppk', 'id_rsa', 'ID_ed25519.pub', '.git-credentials', '.npmrc', '.netrc', '_netrc', '.NPMRC',
    ]) {
      denied(read(join(root, name)))
      denied(write(join(root, 'Sub', name, 'x.txt')))
    }
    denied(read(join(root, '.env')))
  })

  it.each([
    '.pypirc', '.docker', '.kube', 'prod.env', 'Local.ENV', 'credentials.json', 'Credentials.JSON', 'service-account.json',
    'service-account-prod.json', 'service_account_key.json', 'client_secret_123.apps.json', 'app-firebase-adminsdk-x1.json',
    'application_default_credentials.json', 'AuthKey_1.p8', 'firma.jks', 'debug.KEYSTORE',
  ])('nombres protegidos en cualquier nivel: %s', (name) => {
    denied(read(join(root, name)))
    denied(write(join(root, 'Sub', name, 'x.txt')))
  })

  it.each(['.dockerignore', 'Dockerfile', 'environment.ts', 'credentials.ts', 'service.json'])('%s sigue permitido', (name) => {
    expect(read(join(root, name))).toMatchObject({ allowed: true })
  })

  it('leer dentro de .git, que puede llevar un token', () => {
    denied(read(join(root, '.git', 'config')))
    denied(read(join(root, '.git')))
    denied(read(join(root, '.GIT', 'config')))
  })

  it('escribir dentro de .git', () => {
    denied(write(join(root, '.git', 'hooks', 'pre-commit')))
    denied(write(join(root, '.GIT', 'config')))
    denied(write(join(root, 'Sub', '.git')))
  })

  it('escribir sobre un enlace físico', () => {
    const original = file(join(outside, 'compartido.txt'))
    const linked = join(root, 'duro.txt')
    linkSync(original, linked)
    denied(write(linked))
    expect(read(linked)).toMatchObject({ allowed: true })
  })

  it('la carpeta de datos por defecto, sin opciones', () => {
    const data = dataDir(process.platform, process.env, process.env.HOME ?? process.env.USERPROFILE ?? tmpdir())
    denied(read(join(data, 'kairo.sqlite'), [parse(data).root]))
  })

  it('las exclusiones extra, también por su ruta real', () => {
    const data = join(root, 'datos')
    file(join(data, 'kairo.sqlite'))
    const alias = join(base, 'alias-datos')
    symlinkSync(data, alias, 'junction')
    denied(checkPath(join(data, 'kairo.sqlite'), 'leer', [root], { exclude: [data] }))
    denied(checkPath(join(data, 'kairo.sqlite'), 'leer', [root], { exclude: [alias] }))
    denied(checkPath(join(data, 'nuevo'), 'escribir', [root], { exclude: [alias] }))
  })

  it('las carpetas donde no se escribe', () => {
    const vault = join(root, 'vault')
    file(join(vault, 'nota.md'))
    const options = { readOnly: [vault] }
    expect(checkPath(join(vault, 'nota.md'), 'leer', [root], options)).toMatchObject({ allowed: true })
    denied(checkPath(join(vault, 'nota.md'), 'escribir', [root], options))
    denied(checkPath(join(vault, 'otra.md'), 'escribir', [root], options))
  })

  it.runIf(windows)('carpetas del sistema, con otras mayúsculas y nombre corto', () => {
    const roots = ['C:\\']
    for (const path of [
      'c:\\WINDOWS\\win.ini', 'C:\\Program Files\\x', 'C:\\program files (x86)\\x', 'C:\\ProgramData\\x',
    ]) {
      denied(read(path, roots))
      denied(write(path, roots))
    }
    if (existsSync('C:\\PROGRA~1')) {
      denied(read('C:\\PROGRA~1', roots))
      denied(write('C:\\PROGRA~1\\nuevo.txt', roots))
    }
  })

  it.skipIf(windows)('carpetas del sistema en Mac', () => {
    denied(read('/System/x', ['/']))
    denied(write('/Library/x', ['/']))
  })
})

describe('checkRoot', () => {
  const home = join(base, 'casa', 'yo')
  const project = join(home, 'proyecto')
  mkdirSync(project, { recursive: true })

  it('acepta una carpeta normal y devuelve su ruta real', () => {
    allowed(checkRoot(project, { home }), project)
    const alias = join(base, 'alias-proyecto')
    symlinkSync(project, alias, 'junction')
    allowed(checkRoot(alias, { home }), project)
  })

  it('rechaza el disco, la carpeta personal, sus ancestros y lo protegido', () => {
    const git = join(home, '.ssh')
    mkdirSync(git)
    for (const path of [
      parse(base).root, home, join(base, 'casa'), base, git, join(home, 'no-existe'), join(root, 'dentro.txt'), 'proyecto',
    ]) {
      denied(checkRoot(path, { home }))
    }
    denied(checkRoot(project, { home, exclude: [home] }))
  })
})
