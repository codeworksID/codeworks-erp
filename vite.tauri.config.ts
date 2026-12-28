import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'
import { defineConfig } from 'vite'

const repoRoot = path.dirname(fileURLToPath(import.meta.url))

/**
 * Tauri serves the renderer from a custom `ipc:` scheme. The page's own
 * CSP meta tag is kept (tauri.conf.json `csp` stays null); only the
 * connect-src list needs the IPC origin added.
 */
function cspForTauri(): Plugin {
  return {
    name: 'erp-csp-for-tauri',
    transformIndexHtml(html) {
      return html.replace("connect-src 'self'", "connect-src 'self' ipc: http://ipc.localhost")
    },
  }
}

export default defineConfig({
  root: 'src/renderer',
  plugins: [react(), cspForTauri()],
  resolve: {
    alias: {
      '@shared': path.resolve(repoRoot, 'src/shared'),
      '@main': path.resolve(repoRoot, 'src/main'),
      '@renderer': path.resolve(repoRoot, 'src/renderer'),
      '@preload': path.resolve(repoRoot, 'src/preload'),
      '@': path.resolve(repoRoot, 'src/renderer'),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: path.resolve(repoRoot, 'dist/tauri-renderer'),
    emptyOutDir: true,
  },
  clearScreen: false,
})
