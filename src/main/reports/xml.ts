/**
 * Shared XML string helpers (plan e-invoicing D7).
 *
 * Moved out of `efaktur.ts`; `el` takes an indent string so e-Faktur keeps
 * tabs and UBL uses two spaces per nesting level.
 */

/** Invisible / control characters that break or pollute XML text (tab / newlines aside). */
function isInvisible(code: number): boolean {
  return (
    (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0xfeff
  )
}

/** One-line, XML-safe text: control characters stripped, whitespace collapsed. */
export function text(value: string | null | undefined): string {
  let out = ''
  for (const ch of value ?? '') if (!isInvisible(ch.codePointAt(0) ?? 0)) out += ch
  return out.replace(/\s+/g, ' ').trim()
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** One element line; an empty value still writes a self-closing element. */
export function el(indent: string, name: string, value: string): string {
  return value === '' ? `${indent}<${name}/>` : `${indent}<${name}>${escapeXml(value)}</${name}>`
}

export type XmlAttr = readonly [name: string, value: string | null | undefined]

/**
 * UBL leaf element: attributes with a null or empty value are left out,
 * an empty text value writes nothing (returns null).
 */
export function elA(
  indent: string,
  name: string,
  attrs: readonly XmlAttr[],
  value: string | null | undefined
): string | null {
  const body = text(value)
  if (body === '') return null
  let attributes = ''
  for (const [attrName, attrValue] of attrs) {
    if (attrValue !== null && attrValue !== undefined && attrValue !== '') {
      attributes += ` ${attrName}="${escapeXml(attrValue)}"`
    }
  }
  return `${indent}<${name}${attributes}>${escapeXml(body)}</${name}>`
}
