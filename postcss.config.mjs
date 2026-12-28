/**
 * PostCSS config — wires the Tailwind v4 PostCSS plugin.
 *
 * Tailwind v4 ships as a PostCSS plugin (`@tailwindcss/postcss`). The
 * plugin auto-detects content globs from the project, so no separate
 * `tailwind.config.ts` is required for v4. If we ever need v4 features
 * (custom `@theme` tokens, `@source` overrides) we put them in
 * `src/renderer/src/index.css`, not here.
 */
export default {
  plugins: {
    '@tailwindcss/postcss': {},
  },
}
