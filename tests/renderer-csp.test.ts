/**
 * The page's own CSP meta tag is the only one the app has
 * (`tauri.conf.json` keeps `csp` null).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const html = readFileSync(join(__dirname, '../src/renderer/index.html'), 'utf8')

it('index.html carries a strict CSP', () => {
  expect(html).toContain('http-equiv="Content-Security-Policy"')
  expect(html).toContain("object-src 'none'")
  expect(html).toContain("base-uri 'self'")
  expect(html).not.toContain('fonts.googleapis.com')
  expect(html).not.toContain("'unsafe-eval'")
})

it('keeps the connect-src text vite.tauri.config.ts extends with the IPC origin', () => {
  expect(html).toContain("connect-src 'self'")
})
