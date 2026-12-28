/**
 * Build-time constants baked into the MAIN bundle by electron-vite.
 *
 * electron-vite loads every `MAIN_VITE_*` variable from `.env`,
 * `.env.local`, `.env.[mode]`, `.env.[mode].local` AND from the build
 * process environment, then statically replaces each
 * `import.meta.env.MAIN_VITE_*` expression with a string literal. The
 * renderer bundle never sees these (its prefix is `RENDERER_VITE_`).
 *
 * The authoritative list + semantics live in `.env.example` and
 * `src/main/build-config.ts`. Every key is optional at the type level:
 * an unset variable is replaced with `undefined`.
 */
interface ImportMetaEnv {
  readonly MAIN_VITE_UPDATE_OWNER?: string
  readonly MAIN_VITE_UPDATE_REPO?: string
  readonly MAIN_VITE_WIN_PUBLISHER_NAME?: string
  readonly MAIN_VITE_COMMIT_HASH?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
