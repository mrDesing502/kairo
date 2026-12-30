/** Ejecuta las operaciones de una en una, en el orden en que se piden. Un fallo no frena las siguientes. */
export function createSerial() {
  let last: Promise<unknown> = Promise.resolve()
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = last.then(work, work)
    last = next.catch(() => undefined)
    return next
  }
}
