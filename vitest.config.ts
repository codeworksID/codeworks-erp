import { configDefaults, defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import path from 'node:path'

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
      '@renderer': path.resolve(__dirname, 'src/renderer'),
    },
  },
  test: {
    // Screen tests type and click a lot; a busy machine needs more than 5 s.
    testTimeout: 20_000,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    exclude: [...configDefaults.exclude, 'tests/parity/**'],
    // Wave 1 ships zero test files; without this, vitest exits 1 on "No test files found".
    passWithNoTests: true,
  },
})
