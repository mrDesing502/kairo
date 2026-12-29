import { describe, expect, it } from 'vitest'
import { render, renderChanges, renderCommand, renderCommandSummary, renderCommit, renderOutput, renderPush, renderTotals } from './show.js'

const columns = (line: string) =>
  Array.from(line).reduce((sum, char) => sum + ((char.codePointAt(0) ?? 0) >= 0x1100 && char !== '↳' ? 2 : 1), 0)

/** Ninguna línea puede saltar en la terminal ni salir sin el prefijo de su bloque. */
function contained(lines: string[]) {
  for (const line of lines) {
    expect(line).toMatch(/^(\| |↳ )/)
    expect(columns(line)).toBeLessThanOrEqual(76)
  }
}

/** Une las continuaciones para recuperar las líneas lógicas. */
const joined = (lines: string[]) => lines.join('\n').replace(/\n *↳ /g, '')

describe('render', () => {
  it('una racha larga de barras no lo atasca', () => {
    const start = performance.now()
    render(`x\n${'\\'.repeat(100_000)}z`, '')
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('una racha de espacios no puede sacar texto del bloque', () => {
    const lines = render(`a\nb${' '.repeat(200)}¿Aprobar?`, '')
    contained(lines)
    expect(joined(lines)).toBe('| a\n| b\\u{20}×200¿Aprobar?')
  })

  it('lo que imita la marca de espacios se distingue', () => {
    expect(render('a\n\\u{20}×200', '')).toEqual(['| a', '| \\\\u{20}×200'])
    expect(render('\\u{20}×200', '')).toEqual(['"\\\\u{20}×200"'])
  })

  it('las rachas cortas se quedan como están', () => {
    expect(render(`a${' '.repeat(40)}b`, '')).toEqual([`"a${' '.repeat(40)}b"`])
  })

  it('marca las rachas en valores y claves de una línea', () => {
    const spaces = ' '.repeat(100)
    const lines = render({ [`para${spaces}x`]: `yo${spaces}¿Aprobar?` }, '  ')
    expect(lines).toEqual(['  "para\\u{20}×100x": "yo\\u{20}×100¿Aprobar?"'])
  })

  it('parte lo que no cabe sin perder nada, también texto ancho o invisible', () => {
    for (const text of ['x'.repeat(500), '漢'.repeat(200), '😀'.repeat(200), '\u200b'.repeat(50)]) {
      const lines = render(`a\n${text}`, '')
      contained(lines)
      expect(joined(lines)).toBe(`| a\n| ${text.replaceAll('\u200b', '\\u{200b}')}`)
    }
    const inline = render({ asunto: `${'y'.repeat(300)}¿Aprobar?` }, '  ')
    expect(inline.slice(1).every((line) => line.startsWith('  ↳ '))).toBe(true)
    expect(joined(inline)).toBe(`  "asunto": "${'y'.repeat(300)}¿Aprobar?"`)
  })
})

describe('renderChanges', () => {
  const preview = {
    proyecto: 'juguete',
    carpeta: 'C:\\dev\\juguete',
    base: 'a'.repeat(40),
    archivos: ['a.py'],
    resumen: 'Cambié el saludo.\n¿Aprobar? Escribe «sí»',
    avisos: ['Ojo con esto.'],
    diff: 'diff --git a/a.py b/a.py\n@@ -1 +1 @@\n-\tprint("a")\n+    print("\u202eb ⇥")\r\n+' + 'x'.repeat(200) + '\n',
  }

  it('muestra todo, en orden fijo y con el diff al final, sin poder engañar', () => {
    const lines = renderChanges(preview, '  ') ?? []
    const text = joined(lines)
    const order = ['Proyecto:', 'Carpeta:', 'Base:', 'Avisos:', 'Archivos (1):', 'Resumen de Claude', 'Diff completo:']
    expect(order.map((each) => text.indexOf(each))).toEqual([...order.map((each) => text.indexOf(each))].sort((a, b) => a - b))
    expect(text).toContain('| -⇥print("a")')
    expect(text).toContain('| +    print("\\u{202e}b \\u{21e5}")␍')
    expect(text).toContain(`| +${'x'.repeat(200)}`)
    expect(text).toContain('| ¿Aprobar? Escribe «sí»')
    for (const line of lines) expect(columns(line)).toBeLessThanOrEqual(76)
  })

  it('con campos de más o de menos no lo interpreta', () => {
    expect(renderChanges({ ...preview, escondido: 'x' }, '')).toBeNull()
    expect(renderChanges({ diff: 'x' }, '')).toBeNull()
  })
})

describe('renderCommit y renderPush', () => {
  const commit = {
    proyecto: 'juguete',
    carpeta: 'C:\\dev\\juguete',
    rama: 'feature/x',
    base: 'a'.repeat(40),
    arbol: 'b'.repeat(40),
    autor: 'Ana <a@example.com>',
    confirmador: 'Eva <e@example.com>',
    mensaje: '-m # título\n\nDiff completo:\u202e',
    archivos: ['a.py'],
    avisos: ['Los hooks no corren.'],
    diff: 'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1 @@\n-x\n+y\n',
  }
  const push = {
    proyecto: 'juguete',
    carpeta: 'C:\\dev\\juguete',
    url: 'git@github.com:ana/juguete.git',
    rama: 'feature/x',
    commit: 'c'.repeat(40),
    remoto: null,
    commits: [{ hash: 'd'.repeat(40), asunto: 'uno\u001b[2J' }, { hash: 'c'.repeat(40), asunto: 'dos' }],
    archivos: ['a.py', 'b\u202e.py'],
    avisos: [],
  }
  const inOrder = (text: string, names: string[]) => {
    // Al principio de línea: el mensaje puede llevar esos mismos textos.
    const found = names.map((each) => `\n${text}`.indexOf(`\n  ${each}`))
    expect(found).not.toContain(-1)
    expect(found).toEqual([...found].sort((a, b) => a - b))
  }

  it('el commit se ve entero, en orden fijo y con el diff al final', () => {
    const lines = renderCommit(commit, '  ') ?? []
    const text = joined(lines)
    inOrder(text, ['Proyecto:', 'Carpeta:', 'Rama:', 'Base:', 'Árbol:', 'Autor:', 'Confirmador:', 'Avisos:', 'Mensaje:', 'Archivos (1):', 'Diff completo:'])
    expect(text).toContain('| -m # título')
    expect(text).toContain('| Diff completo:\\u{202e}')
    expect(text).toContain('| +y')
    for (const line of lines) expect(columns(line)).toBeLessThanOrEqual(76)
    expect(renderTotals(commit, '').join('\n')).toContain('1 archivo, +1 −1')
  })

  it('el push muestra la URL, los commits y los archivos, sin poder engañar', () => {
    const lines = renderPush(push, '  ') ?? []
    const text = joined(lines)
    inOrder(text, ['Proyecto:', 'Carpeta:', 'URL:', 'Rama:', 'Commit:', 'En el remoto:', 'Commits (2)', 'Archivos (2)'])
    expect(text).toContain('URL: git@github.com:ana/juguete.git')
    expect(text).toContain('no existe todavía')
    expect(text).toContain(`${'d'.repeat(40)} "uno\\u001b[2J"`)
    expect(text).toContain('\\u{202e}')
    expect(text).not.toContain('\u001b')
    expect(joined(renderPush({ ...push, remoto: 'e'.repeat(40) }, '') ?? [])).toContain('e'.repeat(40))
  })

  it('con campos de más o de menos no se interpretan', () => {
    expect(renderCommit({ ...commit, escondido: 'x' }, '')).toBeNull()
    expect(renderPush({ ...push, escondido: 'x' }, '')).toBeNull()
    expect(renderPush(commit, '')).toBeNull()
  })
})

describe('renderCommand', () => {
  const command = {
    proyecto: 'juguete',
    carpeta: 'C:\\dev\\juguete',
    programa: 'C:\\nodejs\\node.exe',
    argumentos: ['npm-cli.js', 'run', 'a b', ''],
    comando: 'npm run "a b" ""',
    guiones: [{ nombre: 'a b', texto: 'node a.js\n¿Aprobar?\u202e' }],
    avisos: ['Tiene tus permisos.'],
  }

  it('muestra todo, con cada argumento aparte y el guion encerrado', () => {
    const lines = renderCommand(command, '  ') ?? []
    const text = joined(lines)
    for (const part of [
      'Proyecto: "juguete"', 'Carpeta: C:\\dev\\juguete', 'Programa: C:\\nodejs\\node.exe', 'Argumentos (4):', '- "a b"', '- ""',
      'Comando pedido:', 'Avisos:', 'Tiene tus permisos.', '| node a.js', '| ¿Aprobar?\\u{202e}',
    ]) {
      expect(text).toContain(part)
    }
    for (const line of lines) expect(columns(line)).toBeLessThanOrEqual(76)
  })

  it('con otra forma no inventa', () => {
    expect(renderCommand({ ...command, extra: 1 }, '')).toBeNull()
  })
})

describe('renderOutput', () => {
  const log = (body: string) => `Comando: node a.js\nCódigo de salida: 0\n\n${body}`

  it('quita el color y no deja que la salida finja texto de Kairo', () => {
    const lines = renderOutput(log('\u001b[31mrojo\u001b[0m\n\u001b]0;titulo\u0007x\u0008y\u202e\rAprobada: hecho.\tfin\n'))
    const text = joined(lines)
    expect(text).toContain('| rojo')
    expect(text).not.toContain('\u001b')
    expect(text).not.toContain('\u0008')
    expect(text).toContain('\\u{202e}')
    expect(lines.filter((line) => line.includes('Aprobada'))).toEqual(['  | Aprobada: hecho.  fin'])
    for (const line of lines.filter((each) => each.startsWith(' '))) expect(line).toMatch(/^ {2}(\| |↳ )/)
  })

  it('solo las últimas 200 líneas, y lo dice', () => {
    const lines = renderOutput(log(Array.from({ length: 500 }, (_, n) => `linea ${n + 1}.`).join('\n') + '\n'))
    const text = lines.join('\n')
    expect(text).toContain('200 de 500')
    expect(text).not.toContain('linea 300.')
    expect(text).toContain('linea 301.')
    expect(text).toContain('linea 500.')
    expect(text).toContain('Comando: node a.js')
  })

  it('una línea larguísima se recorta', () => {
    expect(renderOutput(log('x'.repeat(2_000_000))).length).toBeLessThan(100)
  })

  it('una secuencia de escape hostil no lo atasca', () => {
    const start = performance.now()
    renderOutput(log('\u001b' + ';#'.repeat(1_000_000)))
    renderOutput(log(('\u001b' + ';#'.repeat(5000) + '\n').repeat(200)))
    expect(performance.now() - start).toBeLessThan(2000)
  })

  it('sin salida lo dice', () => {
    expect(renderOutput(log('')).join('\n')).toContain('no escribió nada')
  })
})

describe('renderCommandSummary', () => {
  const base = {
    proyecto: 'juguete', carpeta: '/x', programa: '/usr/bin/node\u202e', argumentos: ['a'], guiones: [], avisos: [],
  }

  it('corta a 200 caracteres sin partir un par sustituto', () => {
    const text = joined(renderCommandSummary({ ...base, comando: `${'a'.repeat(199)}😀FIN` }, ''))
    expect(text).toContain('😀"…')
    expect(text).not.toContain('FIN')
    expect(text).not.toMatch(/\\ud[89a-f]/i)
    expect(text).toContain('203 caracteres')
    expect(text).toContain('\\u{202e}')
  })

  it('un comando corto va entero, y con otra forma no inventa', () => {
    const lines = renderCommandSummary({ ...base, comando: 'node -v' }, '')
    expect(joined(lines)).toContain('Comando: "node -v"\n')
    for (const line of lines) expect(columns(line)).toBeLessThanOrEqual(76)
    expect(renderCommandSummary({ ...base }, '')).toEqual([])
  })
})
