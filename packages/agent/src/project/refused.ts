/** Un «no» cuyo mensaje se muestra tal cual a la persona: la orden termina `fallida`. */
export class Refused extends Error {}

export function refuse(message: string): never {
  throw new Refused(message)
}
