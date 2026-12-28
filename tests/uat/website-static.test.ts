/**
 * Post-merge UAT (plan post-merge-uat): website and app UI checks that
 * need no browser.
 *
 * - The Indonesian and English website dictionaries have the same keys,
 *   the same kind of value and the same {placeholders}.
 * - No emoji or check-mark glyphs in the website or the app screens
 *   (icons come from lucide).
 * - Nothing moves for people who asked for reduced motion, and nothing on
 *   the site loops without end.
 * - The site header uses the CodeWorks ERP mark and the site has an icon.
 * - The site is a free, open source landing + download site: no shop,
 *   account or API routes, no prices or licence keys in the copy, and the
 *   source and download links are there.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { en } from '../../website/lib/dict/en'
import { id } from '../../website/lib/dict/id'

type Tree = { [key: string]: unknown }

function leaves(tree: unknown, prefix = ''): Map<string, unknown> {
  const out = new Map<string, unknown>()
  if (tree !== null && typeof tree === 'object' && !Array.isArray(tree)) {
    for (const [k, v] of Object.entries(tree as Tree)) {
      for (const [p, leaf] of leaves(v, prefix ? `${prefix}.${k}` : k)) out.set(p, leaf)
    }
  } else if (Array.isArray(tree)) {
    tree.forEach((v, i) => {
      for (const [p, leaf] of leaves(v, `${prefix}[${i}]`)) out.set(p, leaf)
    })
  } else {
    out.set(prefix, tree)
  }
  return out
}

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()

function files(dir: string, ext: RegExp, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) files(p, ext, out)
    else if (ext.test(e.name)) out.push(p)
  }
  return out
}

describe('UAT: website dictionaries', () => {
  const idLeaves = leaves(id)
  const enLeaves = leaves(en)

  it('Indonesian and English have exactly the same keys', () => {
    expect([...enLeaves.keys()].sort()).toEqual([...idLeaves.keys()].sort())
  })

  it('every value has the same kind and the same placeholders in both languages', () => {
    for (const [key, idValue] of idLeaves) {
      const enValue = enLeaves.get(key)
      expect(typeof enValue, key).toBe(typeof idValue)
      if (typeof idValue === 'string') {
        expect((enValue as string).trim().length, `${key} is empty in en`).toBeGreaterThan(0)
        expect(idValue.trim().length, `${key} is empty in id`).toBeGreaterThan(0)
        expect(placeholders(enValue as string), key).toEqual(placeholders(idValue))
      }
      if (typeof idValue === 'function') {
        expect((enValue as (...a: unknown[]) => unknown).length, key).toBe(idValue.length)
      }
    }
  })
})

describe('UAT: icons, not emoji', () => {
  const glyph = /\p{Emoji_Presentation}|[✓✔✕✗✅❌⭐]/u
  const roots = ['website/app', 'website/components', 'website/lib', 'src/renderer']

  it('no screen or site text uses an emoji or a check-mark glyph', () => {
    const hits: string[] = []
    for (const root of roots) {
      for (const f of files(resolve(root), /\.(tsx?|json)$/)) {
        readFileSync(f, 'utf8')
          .split('\n')
          .forEach((line, i) => {
            if (glyph.test(line)) hits.push(`${f}:${i + 1}`)
          })
      }
    }
    expect(hits).toEqual([])
  })
})

describe('UAT: motion respects the visitor', () => {
  const css = readFileSync(resolve('website/app/globals.css'), 'utf8')

  /** [start, end) of every `@media (prefers-reduced-motion: no-preference)` block. */
  function motionBlocks(): Array<[number, number]> {
    const out: Array<[number, number]> = []
    const re = /@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{/g
    for (const m of css.matchAll(re)) {
      let depth = 1
      let i = (m.index ?? 0) + m[0].length
      while (i < css.length && depth > 0) {
        if (css[i] === '{') depth++
        else if (css[i] === '}') depth--
        i++
      }
      out.push([m.index ?? 0, i])
    }
    return out
  }

  it('every animation sits inside a no-preference motion block', () => {
    const blocks = motionBlocks()
    expect(blocks.length).toBeGreaterThan(0)
    const animations = [...css.matchAll(/^\s*animation:/gm)].map((m) => m.index ?? 0)
    expect(animations.length).toBeGreaterThan(0)
    for (const at of animations) {
      expect(
        blocks.some(([s, e]) => at > s && at < e),
        `animation at offset ${at}`
      ).toBe(true)
    }
  })

  it('nothing on the site moves without end', () => {
    expect(css).not.toMatch(/\binfinite\b/)
    for (const root of ['website/app', 'website/components']) {
      for (const f of files(resolve(root), /\.tsx$/)) {
        expect(readFileSync(f, 'utf8'), f).not.toMatch(/animate-(ping|pulse|bounce|spin)/)
      }
    }
  })
})

describe('UAT: brand', () => {
  it('the site header uses the CodeWorks ERP mark and the site has an icon', () => {
    const layout = readFileSync(resolve('website/app/[lang]/layout.tsx'), 'utf8')
    expect(layout).toMatch(/import \{ BrandMark \} from '@\/components\/BrandMark'/)
    expect(layout).toMatch(/<BrandMark\b/)
    expect(existsSync(resolve('website/app/icon.svg'))).toBe(true)
    expect(readFileSync(resolve('website/app/icon.svg'), 'utf8')).toMatch(/^<svg[\s>]/)
  })
})

describe('UAT: free and open source site', () => {
  const SOURCE = 'https://github.com/codeworksID/codeworks-erp'

  it('only the landing, download, FAQ and legal pages exist', () => {
    const pages = files(resolve('website/app'), /^(page|route)\.tsx?$/)
      .map((f) => f.slice(resolve('website/app').length + 1).replace(/\\/g, '/'))
      .sort()
    expect(pages).toEqual([
      '[lang]/download/page.tsx',
      '[lang]/faq/page.tsx',
      '[lang]/legal/[doc]/page.tsx',
      '[lang]/page.tsx',
    ])
    expect(existsSync(resolve('website/auth.ts'))).toBe(false)
  })

  it('the copy has no prices, purchases or licence keys, in either language', () => {
    const banned =
      /\bRp\b|\bPro\b|add-on|pricing|\bharga\b|midtrans|licen[cs]e key|product key|kunci produk/i
    for (const [lang, dict] of [
      ['id', id],
      ['en', en],
    ] as const) {
      for (const [key, value] of leaves(dict)) {
        if (typeof value === 'string') expect(value, `${lang}.${key}`).not.toMatch(banned)
      }
    }
  })

  it('both languages say free and open source under the MIT licence', () => {
    for (const dict of [id, en]) {
      expect(dict.meta.description).toMatch(/MIT/)
      expect(dict.home.openBody).toMatch(/MIT/)
    }
  })

  it('the source and download links are wired up', () => {
    const site = readFileSync(resolve('website/lib/site.ts'), 'utf8')
    expect(site).toContain(`'${SOURCE}'`)
    expect(site).toMatch(/process\.env\.DOWNLOAD_URL/)
    expect(site).toMatch(/releases\/latest/)
    const layout = readFileSync(resolve('website/app/[lang]/layout.tsx'), 'utf8')
    expect(layout).toMatch(/SOURCE_URL/)
    const download = readFileSync(resolve('website/app/[lang]/download/page.tsx'), 'utf8')
    expect(download).toMatch(/downloadUrl\(\)/)
  })

  it('links to the repository only once it is published', () => {
    for (const page of ['layout.tsx', 'page.tsx', 'download/page.tsx']) {
      const src = readFileSync(resolve('website/app/[lang]', page), 'utf8')
      const uses = src.split('SOURCE_PUBLISHED').length - 1
      expect(uses, page).toBeGreaterThan(1)
    }
    for (const dict of [id, en]) expect(dict.download.soonTitle.length).toBeGreaterThan(0)
  })

  it('the site needs no server-side packages or secrets', () => {
    const pkg = JSON.parse(readFileSync(resolve('website/package.json'), 'utf8'))
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })
    for (const gone of ['next-auth', 'nodemailer', 'postgres', 'pg', 'zod', '@types/nodemailer']) {
      expect(deps, gone).not.toContain(gone)
    }
    const envExample = readFileSync(resolve('website/.env.example'), 'utf8')
    expect(envExample).not.toMatch(/DATABASE_URL|MIDTRANS|AUTH_|SMTP|PRIVATE_KEY/)
  })
})
