import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: [
      'test/**/*.test.ts',
      'api/**/*.test.ts',
      'pipeline/**/*.test.ts',
      'craft/**/*.test.ts',
      'contract/**/*.test.ts',
    ],
    environment: 'node',
  },
})
