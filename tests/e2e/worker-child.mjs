// Un equipo de verdad en su propio proceso, con un ejecutor de juguete: el efecto es una línea en un archivo.
import { createClient } from '@supabase/supabase-js'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import process from 'node:process'
import { queueClient } from '../../apps/cli/dist/queue-client.js'
import { createWorker } from '../../packages/agent/dist/index.js'
import { createSupabaseQueue } from '../../packages/core/dist/index.js'

const { SUPABASE_URL, SUPABASE_KEY, E2E_EMAIL, E2E_PASSWORD, E2E_FILE } = process.env
const [device, hang] = process.argv.slice(2)

const client = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
const { error } = await client.auth.signInWithPassword({ email: E2E_EMAIL, password: E2E_PASSWORD })
if (error) throw new Error(`No pude entrar: ${error.message}`)

const say = (mark) => process.stdout.write(`${mark}\n`)
/** Se queda aquí hasta que maten el proceso. */
const stuck = () => new Promise(() => {})
const queue = createSupabaseQueue(queueClient(client))

createWorker({
  queue: {
    ...queue,
    claim: async (...args) => {
      const claim = await queue.claim(...args)
      say(claim ? 'RECLAMADA' : 'NADA')
      return claim
    },
  },
  device,
  capabilities: ['claude', 'n8n'],
  sha256: (text) => createHash('sha256').update(text).digest('hex'),
  history: { add: (entry) => say(`HISTORIAL ${entry.action} ${entry.outcome}`) },
  async execute(job) {
    if (hang === 'antes') {
      say('ANTES')
      return stuck()
    }
    const approval = job.approvals.find((each) => each.status === 'aprobada')
    if (!approval) {
      await job.requestApproval({ action: 'escribir-linea', preview: { linea: 'una' } })
      return { kind: 'espera_aprobacion' }
    }
    await job.withApproval(approval, 'escribir-linea', { linea: 'una' }, async (content) => {
      appendFileSync(E2E_FILE, `${content.linea}\n`)
      if (hang === 'despues') {
        say('DESPUES')
        await stuck()
      }
    })
    return { kind: 'terminada', status: 'hecha', result: 'escrita' }
  },
}).start()
