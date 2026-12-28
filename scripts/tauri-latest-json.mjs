#!/usr/bin/env node
/**
 * Write the Tauri updater manifest (`latest.json`) for a GitHub release.
 *
 *   node scripts/tauri-latest-json.mjs <version> <installer-url> <sig-file> <out>
 *
 * `signature` is the text of <sig-file> trimmed; `pub_date` is the ISO 8601
 * timestamp of the run; the single platform is `windows-x86_64`. Missing
 * arguments exit 1 and write nothing (design D11, plan global-ready).
 */
import { readFileSync, writeFileSync } from 'node:fs'

const [version, url, signaturePath, out] = process.argv.slice(2)
if (!version || !url || !signaturePath || !out) {
  console.error(
    'usage: node scripts/tauri-latest-json.mjs <version> <installer-url> <sig-file> <out>'
  )
  process.exit(1)
}

const signature = readFileSync(signaturePath, 'utf8').trim()
const manifest = {
  version,
  notes: '',
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': { signature, url },
  },
}

writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`)
