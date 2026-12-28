import type { QueueClient } from '@kairo/core'
import type { SupabaseClient } from '@supabase/supabase-js'

/** Adapta `SupabaseClient` a lo que pide la cola de core. */
export function queueClient(client: SupabaseClient): QueueClient {
  return {
    rpc: (fn, args) => client.rpc(fn, args),
    select: ({ table, columns, status, ascending, limit }) =>
      client.from(table).select(columns).in('status', status).order('created_at', { ascending }).limit(limit),
  }
}
