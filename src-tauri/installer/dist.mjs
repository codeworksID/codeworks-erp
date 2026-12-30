#!/usr/bin/env node
/**
 * Build the installer for the computer this runs on: `npm run dist`.
 *
 * On Windows,
 * Tauri names it "CodeWorks ERP_<version>_x64-setup.exe" and has no setting
 * for that. GitHub turns the space into a dot, and the download links expect
 * release/CodeWorks-ERP-<version>-x64.exe, so the file is copied to that name.
 *
 * On a Mac it is one disk image for Apple silicon and Intel, copied to
 * release/CodeWorks-ERP-<version>-mac.dmg. The app updates itself from the
 * `.app.tar.gz` next to it, which is only made with an updater signing key.
 *
 * Extra arguments go to `tauri build`.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const targetDir = resolve(root, process.env.CARGO_TARGET_DIR ?? 'src-tauri/target')
const release = join(root, 'release')
const mac = process.platform === 'darwin'
const MAC_TARGET = 'universal-apple-darwin'
const bundles = join(targetDir, mac ? MAC_TARGET : '', 'release/bundle')
const built = mac
  ? join(bundles, 'dmg', `CodeWorks ERP_${version}_universal.dmg`)
  : join(bundles, 'nsis', `CodeWorks ERP_${version}_x64-setup.exe`)
const installer = join(release, `CodeWorks-ERP-${version}-${mac ? 'mac.dmg' : 'x64.exe'}`)

/** What the updater downloads: on Windows that is the installer itself. */
const update = mac ? join(bundles, 'macos/CodeWorks ERP.app.tar.gz') : built
const updateCopy = mac ? join(release, `CodeWorks-ERP-${version}-mac.app.tar.gz`) : installer

// An old file must never pass for the result of this build.
for (const file of [built, update, `${update}.sig`]) rmSync(file, { force: true })

const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js')
const build = spawnSync(process.execPath, [cli, 'build', ...(mac ? ['--target', MAC_TARGET] : []), ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
})
if (build.status !== 0) process.exit(build.status ?? 1)
if (!existsSync(built)) {
  console.error(`tauri build finished, but the installer is missing: ${built}`)
  process.exit(1)
}

mkdirSync(release, { recursive: true })
copyFileSync(built, installer)
// Only there when the build was given an updater signing key.
rmSync(`${updateCopy}.sig`, { force: true })
if (existsSync(`${update}.sig`)) {
  if (update !== built) copyFileSync(update, updateCopy)
  copyFileSync(`${update}.sig`, `${updateCopy}.sig`)
}
console.log(`${installer} (${statSync(installer).size} bytes)`)
