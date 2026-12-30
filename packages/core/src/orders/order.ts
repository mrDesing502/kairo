import { z } from 'zod'
import { canonical } from '../record/canonical.js'
import { hasUnstorableText } from '../record/text.js'
import { splitCommand, type CommandError } from './command.js'
import { DEVICES, type Device } from '../tasks/task.js'

export const CAPABILITIES = ['claude', 'n8n', 'vault'] as const
export const ORDER_TYPES = ['trabajo', 'documento', 'correo', 'evento'] as const
export const ORDER_STATUSES = [
  'en_cola', 'por_confirmar', 'en_curso', 'espera_aprobacion', 'por_revisar', 'hecha', 'fallida', 'cancelada',
] as const
export const APPROVAL_STATUSES = ['pendiente', 'aprobada', 'rechazada', 'usada'] as const

export type Capability = (typeof CAPABILITIES)[number]
export type OrderType = (typeof ORDER_TYPES)[number]
export type OrderStatus = (typeof ORDER_STATUSES)[number]

export type Order = {
  id: string
  type: OrderType
  request: string
  project: string | null
  needs: Capability[]
  status: OrderStatus
  claimedBy: string | null
  /** El único equipo que puede ejecutarla; `null`, cualquiera. */
  device: Device | null
  /** No se entrega antes de este instante (reloj de la base). */
  notBefore: string | null
  effectStarted: boolean
  result: string | null
  createdAt: string
}

export type Approval = {
  id: string
  orderId: string
  action: string
  preview: unknown
  payloadHash: string
  status: (typeof APPROVAL_STATUSES)[number]
  /** La prueba de la clave de comandos o de la de sesión, si se aprobó desde otro equipo. */
  proof?: string | null
}

/** Lectura: sin límites de largo, para no esconder lo que la base ya aceptó. */
export const orderSchema: z.ZodType<Order> = z.object({
  id: z.guid(),
  type: z.enum(ORDER_TYPES),
  request: z.string(),
  project: z.string().nullable(),
  needs: z.array(z.enum(CAPABILITIES)),
  status: z.enum(ORDER_STATUSES),
  claimedBy: z.string().nullable(),
  device: z.enum(DEVICES).nullable(),
  notBefore: z.iso.datetime({ precision: 3 }).nullable(),
  effectStarted: z.boolean(),
  result: z.string().nullable(),
  createdAt: z.iso.datetime({ precision: 3 }),
})

export const approvalSchema: z.ZodType<Approval> = z.object({
  id: z.guid(),
  orderId: z.guid(),
  action: z.string(),
  // Sin transformar: lo que se muestra y se firma es exactamente lo que llegó.
  preview: z.unknown(),
  payloadHash: z.string(),
  status: z.enum(APPROVAL_STATUSES),
  proof: z.string().nullable().optional(),
})

const storable = (value: string) => !hasUnstorableText(value)
const text = (max: number) => z.string().trim().min(1).max(max).refine(storable, 'Tiene caracteres que no se pueden guardar')

/** Lo que un equipo manda a `create_order`. Los límites son los de la función SQL. */
export const newOrderSchema = z.object({
  id: z.uuid(),
  type: z.enum(ORDER_TYPES),
  request: text(4000),
  project: text(200).nullable(),
  needs: z.array(z.enum(CAPABILITIES)).refine((needs) => new Set(needs).size === needs.length, 'Capacidades repetidas'),
  createdAt: z.iso.datetime({ precision: 3 }),
  // Con valor por defecto: las órdenes ya anotadas en la bandeja no lo traen.
  device: z.enum(DEVICES).nullable().default(null),
})

export type NewOrder = z.infer<typeof newOrderSchema>

const NEEDS: Record<OrderType, Capability[]> = {
  trabajo: ['claude'],
  documento: ['claude', 'n8n'],
  correo: ['claude', 'n8n'],
  evento: ['claude', 'n8n'],
}

/** El vault solo existe en la PC. El trabajo se hace donde se pide, y lo pedido desde el teléfono, en la Mac. */
function deviceFor(type: OrderType, needs: Capability[], from: Device | undefined): Device | null {
  if (needs.includes('vault')) return 'pc'
  if (type !== 'trabajo' || from === undefined) return null
  return from === 'telefono' ? 'mac' : from
}

export function createOrder(
  input: { type: OrderType; request: string; project?: string | null; needs?: Capability[] },
  /** `from`: el equipo desde el que se pide. */
  { id, createdAt, from }: { id: string; createdAt: string; from?: Device },
): NewOrder {
  const { type, request, project = null, needs = NEEDS[type] } = input
  const device = deviceFor(type, needs, from)
  return newOrderSchema.parse({ id, type, request, project, needs: [...needs], createdAt, device })
}

/** Firma del contenido aprobado. `sha256` llega de fuera: core no usa Node. */
export function payloadHash(action: string, preview: unknown, sha256: (text: string) => string): string {
  return sha256(canonical({ action, preview }))
}

/** Lo que pide una orden `trabajo`. Solo `trabajo` la hace Claude. */
export type WorkRequest =
  | { kind: 'trabajo' }
  | { kind: 'commit'; message: string }
  | { kind: 'push' }
  | { kind: 'ejecutar'; args: string[] }
  | {
      kind: 'invalido'
      reason: 'sin_mensaje' | 'mensaje_no_guardable' | 'push_con_texto' | 'comando_no_guardable' | CommandError
    }

/** La única lectura de `/commit <mensaje>`, `/push` y `/ejecutar <comando>`, para la CLI y el ejecutor. */
export function parseWorkRequest(request: string): WorkRequest {
  const found = /^\/(commit|push|ejecutar)(?:\s+([\s\S]*))?$/i.exec(request.trim())
  if (!found) return { kind: 'trabajo' }
  const verb = found[1]?.toLowerCase()
  const rest = (found[2] ?? '').trim()
  if (verb === 'push') return rest ? { kind: 'invalido', reason: 'push_con_texto' } : { kind: 'push' }
  if (verb === 'ejecutar') {
    if (!storable(rest)) return { kind: 'invalido', reason: 'comando_no_guardable' }
    const split = splitCommand(rest)
    return split.ok ? { kind: 'ejecutar', args: split.args } : { kind: 'invalido', reason: split.reason }
  }
  if (!rest) return { kind: 'invalido', reason: 'sin_mensaje' }
  if (!storable(rest)) return { kind: 'invalido', reason: 'mensaje_no_guardable' }
  return { kind: 'commit', message: rest }
}
