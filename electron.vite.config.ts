import { execFileSync } from 'node:child_process'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin, loadEnv } from 'electron-vite'
import type { Plugin } from 'vite'

/**
 * Build-time trust anchors (see `src/main/build-config.ts` and
 * `.env.example`). electron-vite bakes every `MAIN_VITE_*` variable from
 * `.env*` files and the build environment into the MAIN bundle; this
 * plugin only warns when the updater values are missing (such a build
 * never auto-updates).
 */
function buildTimeConfigGuard(mode: string, command: 'build' | 'serve'): Plugin {
  return {
    name: 'erp-build-time-config-guard',
    buildStart() {
      if (command !== 'build' || mode !== 'production') return
      const env = loadEnv(mode, process.cwd(), 'MAIN_VITE_')
      for (const key of [
        'MAIN_VITE_UPDATE_OWNER',
        'MAIN_VITE_UPDATE_REPO',
        'MAIN_VITE_WIN_PUBLISHER_NAME',
      ]) {
        if ((env[key]?.trim() ?? '') === '') {
          this.warn(`[build-time config] ${key} is not set (see .env.example)`)
        }
      }
    },
  }
}

/**
 * Commit hash for support bundles, resolved at BUILD time so the packaged
 * app never spawns git. An explicit MAIN_VITE_COMMIT_HASH (CI) wins.
 */
function resolveCommitHash(): string {
  if (process.env.MAIN_VITE_COMMIT_HASH) return process.env.MAIN_VITE_COMMIT_HASH
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

/**
 * Dev-loop switches (`ERP_DEV_NO_SEED`, `ERP_DEV_NO_DEMO`) read by the
 * main process via `process.env`. electron-vite only exposes `MAIN_VITE_*`
 * from `.env*` files, so a value in `.env.local` would otherwise never reach
 * main. Inline them for `npm run dev` ONLY — production builds never bake
 * them in (and main ignores them when packaged regardless). A value set in
 * the shell still wins because `loadEnv` merges `process.env`.
 */
function devOnlyFlags(mode: string, command: 'build' | 'serve'): Record<string, string> {
  if (command !== 'serve') return {}
  const env = loadEnv(mode, process.cwd(), 'ERP_DEV_')
  const flags: Record<string, string> = {}
  for (const key of ['ERP_DEV_NO_SEED', 'ERP_DEV_NO_DEMO']) {
    if (env[key] !== undefined) flags[`process.env.${key}`] = JSON.stringify(env[key].trim())
  }
  return flags
}

export default defineConfig(({ mode, command }) => ({
  main: {
    plugins: [externalizeDepsPlugin(), buildTimeConfigGuard(mode, command)],
    define: {
      'import.meta.env.MAIN_VITE_COMMIT_HASH': JSON.stringify(resolveCommitHash()),
      ...devOnlyFlags(mode, command),
    },
    build: {
      outDir: 'dist/main',
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'dist/preload',
      rollupOptions: {
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    plugins: [react()],
    // Mirror the tsconfig path aliases so renderer imports like
    // `@renderer/components/DataTable` resolve at build time.
    resolve: {
      alias: {
        '@shared': path.resolve(__dirname, 'src/shared'),
        '@main': path.resolve(__dirname, 'src/main'),
        '@renderer': path.resolve(__dirname, 'src/renderer'),
        '@preload': path.resolve(__dirname, 'src/preload'),
        '@': path.resolve(__dirname, 'src/renderer'),
      },
    },
    build: {
      outDir: 'dist/renderer',
    },
  },
}))
