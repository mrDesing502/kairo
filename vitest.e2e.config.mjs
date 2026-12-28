import { defineConfig } from 'vitest/config'

// Aparte de `npm test`: necesita el Supabase local y los paquetes ya compilados.
export default defineConfig({
  test: { include: ['tests/e2e/**/*.e2e.mjs'], testTimeout: 90_000, hookTimeout: 60_000 },
})
