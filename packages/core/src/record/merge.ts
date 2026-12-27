import { canonical } from './canonical.js'
import type { Rec } from './record.js'
import { compareStamps, type Stamp } from './stamp.js'

type Cell = { value: unknown; stamp: Stamp }

function cells<F extends object>(rec: Rec<F>): Map<string, Cell> {
  const stamps = rec.stamps as Record<string, Stamp>
  return new Map(Object.entries(rec.fields).map(([key, value]) => [key, { value, stamp: stamps[key] ?? '' }]))
}

/**
 * Gana el sello mayor. Con el mismo sello (solo posible por un error o dos equipos con el mismo id)
 * gana el valor cuyo JSON canónico sea mayor por código de carácter, para que el orden no importe.
 */
function winner(a: Cell, b: Cell): Cell {
  const byStamp = compareStamps(a.stamp, b.stamp)
  if (byStamp !== 0) return byStamp > 0 ? a : b
  return canonical(a.value) >= canonical(b.value) ? a : b
}

export function mergeRecord<F extends object>(a: Rec<F>, b: Rec<F>): Rec<F> {
  if (a.kind !== b.kind || a.id !== b.id) {
    throw new Error(`No se pueden fusionar registros distintos: ${a.kind}/${a.id} y ${b.kind}/${b.id}`)
  }

  const merged = cells(a)
  for (const [key, cell] of cells(b)) {
    const mine = merged.get(key)
    merged.set(key, mine ? winner(mine, cell) : cell)
  }
  const entries = [...merged].sort(([x], [y]) => (x < y ? -1 : 1))

  return {
    kind: a.kind,
    id: a.id,
    createdAt: a.createdAt <= b.createdAt ? a.createdAt : b.createdAt,
    fields: Object.fromEntries(entries.map(([key, cell]) => [key, cell.value])) as F,
    stamps: Object.fromEntries(entries.map(([key, cell]) => [key, cell.stamp])) as Record<keyof F, Stamp>,
  }
}
