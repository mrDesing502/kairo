import type { QueueClient } from '@kairo/core'
import type { SupabaseClient } from '@supabase/supabase-js'

/** Adapta `SupabaseClient` a lo que pide la cola de core. */
export function queueClient(client: SupabaseClient): QueueClient {
  return {
    rpc: (fn, args) => client.rpc(fn, args),
    select: ({ table, columns, status, ascending, limit, orderId }) => {
      const query = client.from(table).select(columns).in('status', status)
      return (orderId === undefined ? query : query.eq('order_id', orderId))
        .order('created_at', { ascending })
        .limit(limit)
    },
  }
}
