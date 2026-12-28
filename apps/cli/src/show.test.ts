import { describe, expect, it } from 'vitest'
import { render } from './show.js'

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
