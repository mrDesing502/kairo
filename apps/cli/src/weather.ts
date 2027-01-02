import { saveCity, savedCity, searchCity, weatherLine, type City, type LocalState } from '@kairo/agent'

const USAGE = 'Usa /clima, /clima ciudad <nombre>, /clima elegir <n> o /clima quitar.'
const NOT_SET = 'No tienes ciudad para el clima. Configúrala con /clima ciudad <nombre>.'
const NO_NETWORK = 'Con --ahora no consulto la red.'

const label = ({ name, region, country }: City) => [name, region, country].filter(Boolean).join(', ')

/** `fetch` es `null` con la hora simulada. */
export function createWeatherCommands({ local, fetch: fetcher }: { local: LocalState; fetch: typeof fetch | null }) {
  /** La última búsqueda con varias coincidencias: a ella se refieren los números. */
  let found: City[] = []

  async function use(city: City): Promise<string> {
    await saveCity(local, city)
    return `Listo: usaré el clima de ${label(city)}.`
  }

  async function current(): Promise<string> {
    const city = await savedCity(local)
    if (!city) return NOT_SET
    if (!fetcher) return NO_NETWORK
    return weatherLine(fetcher, city).catch(() => 'No pude consultar el clima.')
  }

  async function search(query: string): Promise<string> {
    if (!fetcher) return NO_NETWORK
    const cities = await searchCity(fetcher, query).catch(() => null)
    if (!cities) return 'No pude buscar la ciudad: revisa la conexión.'
    found = cities
    const [first] = cities
    if (!first) return `No encontré «${query}».`
    if (cities.length === 1) return use(first)
    const list = cities.map((city, index) => `  ${index + 1}. ${label(city)}`)
    return ['Encontré varias:', ...list, 'Elige con /clima elegir <n>.'].join('\n')
  }

  async function choose(number: string): Promise<string> {
    if (found.length === 0) return 'Primero busca con /clima ciudad <nombre>.'
    const city = /^\d+$/.test(number) ? found[Number(number) - 1] : undefined
    return city ? use(city) : `Escribe un número del 1 al ${found.length}.`
  }

  return {
    async run(argument: string): Promise<string> {
      if (!argument) return current()
      const [, verb = '', rest = ''] = /^(\S+)\s*(.*)$/.exec(argument) ?? []
      switch (verb.toLowerCase()) {
        case 'ciudad':
          return rest ? search(rest) : USAGE
        case 'elegir':
          return choose(rest)
        case 'quitar':
          if (rest) return USAGE
          await saveCity(local, null)
          return 'Listo: ya no consulto el clima.'
        default:
          return USAGE
      }
    },
  }
}
