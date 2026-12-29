#!/usr/bin/env node
/**
 * Build the Windows installer: `npm run dist`.
 *
 * Tauri names it "CodeWorks ERP_<version>_x64-setup.exe" and has no setting
 * for that. GitHub turns the space into a dot, and the download links expect
 * release/CodeWorks-ERP-<version>-x64.exe, so the file is copied to that name.
 * Extra arguments go to `tauri build`.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const targetDir = resolve(root, process.env.CARGO_TARGET_DIR ?? 'src-tauri/target')
const built = join(targetDir, 'release/bundle/nsis', `CodeWorks ERP_${version}_x64-setup.exe`)

// An old file must never pass for the result of this build.
for (const file of [built, `${built}.sig`]) rmSync(file, { force: true })

const cli = join(root, 'node_modules/@tauri-apps/cli/tauri.js')
const build = spawnSync(process.execPath, [cli, 'build', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, CARGO_TARGET_DIR: targetDir },
})
if (build.status !== 0) process.exit(build.status ?? 1)
if (!existsSync(built)) {
  console.error(`tauri build finished, but the installer is missing: ${built}`)
  process.exit(1)
}

const release = join(root, 'release')
const installer = join(release, `CodeWorks-ERP-${version}-x64.exe`)
mkdirSync(release, { recursive: true })
copyFileSync(built, installer)
// Only there when the build was given an updater signing key.
rmSync(`${installer}.sig`, { force: true })
if (existsSync(`${built}.sig`)) copyFileSync(`${built}.sig`, `${installer}.sig`)
console.log(`${installer} (${statSync(installer).size} bytes)`)
