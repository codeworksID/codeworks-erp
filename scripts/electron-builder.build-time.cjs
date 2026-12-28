/**
 * Build-time layer for electron-builder (`extends:` target of
 * electron-builder.yml).
 *
 * electron-builder cannot expand `${env.*}` macros inside
 * `win.signtoolOptions.publisherName` or the array-typed
 * `publish.publisherName`, so the values that must come from the
 * release environment are injected here and deep-merged UNDER the YAML
 * (the YAML stays the single source of truth for everything else).
 *
 * Inputs — the SAME variable names electron-vite bakes into the main
 * bundle (see `.env.example`), so the updater feed / publisher the app
 * trusts at runtime always match what electron-builder writes into
 * `app-update.yml`:
 *
 *   MAIN_VITE_UPDATE_OWNER        GitHub owner of the Releases feed
 *   MAIN_VITE_UPDATE_REPO         GitHub repo of the Releases feed
 *   MAIN_VITE_WIN_PUBLISHER_NAME  exact CN of the Authenticode certificate
 *
 * Resolution: `process.env` first, then `.env.production.local`,
 * `.env.production`, `.env.local`, `.env` in the project root (the
 * same files electron-vite reads for a production build).
 *
 * Missing values FAIL the packaging step. For smoke builds that never
 * ship, `ERP_ALLOW_UNCONFIGURED_BUILD=1` omits the publish block (no
 * `app-update.yml` → the packaged app's updater stays disabled).
 */
'use strict'

const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const REQUIRED = ['MAIN_VITE_UPDATE_OWNER', 'MAIN_VITE_UPDATE_REPO', 'MAIN_VITE_WIN_PUBLISHER_NAME']

/** Minimal KEY=VALUE parser (comments, optional quotes). Never evaluates. */
function parseDotenv(text) {
  const out = {}
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line
      .slice(0, eq)
      .replace(/^export\s+/, '')
      .trim()
    let value = line.slice(eq + 1).trim()
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

/** Merge `.env*` files (lowest priority first) under `process.env`. */
function loadBuildEnv(projectDir, env) {
  const merged = {}
  for (const file of ['.env', '.env.local', '.env.production', '.env.production.local']) {
    const p = join(projectDir, file)
    if (existsSync(p)) Object.assign(merged, parseDotenv(readFileSync(p, 'utf8')))
  }
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') merged[k] = v
  }
  return merged
}

/**
 * Pure resolver (exported for tests). Returns the electron-builder
 * config fragment, or throws with every missing variable listed.
 */
function resolveBuildTimeBuilderConfig(env, projectDir) {
  const merged = loadBuildEnv(projectDir ?? process.cwd(), env ?? process.env)
  const value = (key) => (typeof merged[key] === 'string' ? merged[key].trim() : '')
  const missing = REQUIRED.filter((key) => value(key) === '')

  if (missing.length > 0) {
    if (value('ERP_ALLOW_UNCONFIGURED_BUILD') === '1') {
      console.warn(
        `[electron-builder] ${missing.join(', ')} not set — ERP_ALLOW_UNCONFIGURED_BUILD=1, ` +
          'building WITHOUT an update feed (the packaged updater stays disabled).'
      )
      return { publish: null }
    }
    throw new Error(
      `[electron-builder] missing build-time configuration: ${missing.join(', ')}. ` +
        'Set them in the release environment or .env.production.local (see .env.example ' +
        'and docs/signing.md). Smoke builds that never ship may set ERP_ALLOW_UNCONFIGURED_BUILD=1.'
    )
  }

  const publisherName = value('MAIN_VITE_WIN_PUBLISHER_NAME')
  return {
    win: {
      signtoolOptions: {
        publisherName,
      },
    },
    publish: {
      provider: 'github',
      owner: value('MAIN_VITE_UPDATE_OWNER'),
      repo: value('MAIN_VITE_UPDATE_REPO'),
      // Written verbatim into app-update.yml; electron-updater's
      // Authenticode check refuses installers signed by anyone else.
      publisherName: [publisherName],
    },
  }
}

module.exports = () => resolveBuildTimeBuilderConfig(process.env, process.cwd())
module.exports.resolveBuildTimeBuilderConfig = resolveBuildTimeBuilderConfig
module.exports.parseDotenv = parseDotenv
