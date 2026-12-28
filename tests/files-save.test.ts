/**
 * `files:saveAs`: main asks where with the Save dialog and writes the
 * bytes; cancel writes nothing; only plain file names are accepted.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { filesHandlers, setFileSaver } from '../src/main/ipc/files-handler'
import { filesChannels } from '../src/shared/ipc-modules/files'

const dir = mkdtempSync(join(tmpdir(), 'erp-save-'))

afterEach(() => setFileSaver(null))

describe('files:saveAs', () => {
  it('writes the bytes where the user chose, starting in Downloads', async () => {
    let asked = ''
    setFileSaver(async (o) => {
      asked = o.defaultPath
      return { canceled: false, filePath: join(dir, 'picked.csv') }
    }, 'C:/Downloads')
    const res = await filesHandlers['files:saveAs']({
      fileName: 'customers_import_template.csv',
      base64: Buffer.from('code,name\nC-1,PT A').toString('base64'),
    })
    expect(res).toMatchObject({ ok: true, saved: true })
    expect(asked).toBe(join('C:/Downloads', 'customers_import_template.csv'))
    expect(readFileSync(join(dir, 'picked.csv'), 'utf8')).toBe('code,name\nC-1,PT A')
  })

  it('cancel saves nothing', async () => {
    setFileSaver(async () => ({ canceled: true }))
    const res = await filesHandlers['files:saveAs']({ fileName: 'a.xlsx', base64: '' })
    expect(res).toEqual({ ok: true, saved: false, path: null })
  })

  it('only plain file names with a known extension', () => {
    const schema = filesChannels['files:saveAs'].requestSchema
    expect(schema.safeParse({ fileName: 'Laporan (Okt).csv', base64: '' }).success).toBe(true)
    for (const bad of ['../x.csv', 'C:\\x.csv', 'run.exe', 'a/b.xlsx']) {
      expect(schema.safeParse({ fileName: bad, base64: '' }).success).toBe(false)
    }
  })
})

process.on('exit', () => rmSync(dir, { recursive: true, force: true }))
