#!/usr/bin/env node
/**
 * Write the Tauri updater manifest (`latest.json`) for a GitHub release.
 *
 *   node scripts/tauri-latest-json.mjs <version> <installer-url> <sig-file> <out>
 *     [<mac-archive-url> <mac-sig-file>]
 *
 * `signature` is the text of <sig-file> trimmed; `pub_date` is the ISO 8601
 * timestamp of the run. The platform is `windows-x86_64`, and with the last two
 * arguments also both kinds of Mac, which share one universal archive. Missing
 * arguments exit 1 and write nothing (design D11, plan global-ready).
 */
import { readFileSync, writeFileSync } from 'node:fs'

const [version, url, signaturePath, out, macUrl, macSignaturePath] = process.argv.slice(2)
if (!version || !url || !signaturePath || !out || (macUrl && !macSignaturePath)) {
  console.error(
    'usage: node scripts/tauri-latest-json.mjs <version> <installer-url> <sig-file> <out> [<mac-archive-url> <mac-sig-file>]'
  )
  process.exit(1)
}

const signature = readFileSync(signaturePath, 'utf8').trim()
const mac = macUrl && {
  signature: readFileSync(macSignaturePath, 'utf8').trim(),
  url: macUrl,
}
const manifest = {
  version,
  notes: '',
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': { signature, url },
    ...(mac && { 'darwin-aarch64': mac, 'darwin-x86_64': mac }),
  },
}

writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`)
