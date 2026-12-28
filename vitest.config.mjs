import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const source = (path) => fileURLToPath(new URL(path, import.meta.url))

export default defineConfig({
  // Las pruebas corren antes del build: los paquetes propios se leen desde su código fuente.
  resolve: {
    alias: [
      { find: /^@kairo\/core$/, replacement: source('./packages/core/src/index.ts') },
      { find: /^@kairo\/core\/store-contract$/, replacement: source('./packages/core/src/sync/store-contract.ts') },
      { find: /^@kairo\/agent$/, replacement: source('./packages/agent/src/index.ts') },
    ],
  },
  test: {
    include: ['packages/*/src/**/*.test.ts', 'apps/*/src/**/*.test.ts', 'tests/**/*.test.mjs'],
  },
})
