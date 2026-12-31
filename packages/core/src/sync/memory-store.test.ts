import { createMemoryStore } from './memory-store.js'
import { runClockContract, runStoreContract } from './store-contract.js'

runStoreContract(async () => createMemoryStore())
runClockContract(() => {
  const store = createMemoryStore()
  return async () => store
})
