/**
 * Coretax e-Faktur reference data and identity helpers, shared by main
 * (the XML exporter + master-data validation) and the renderer (forms).
 *
 * Source: DJP's Faktur Keluaran template v1.6.1 (REF-General sheet) and
 * PER-11/PJ/2025; see `src/main/reports/efaktur.ts` for the export rules.
 */

/** GoodService/Opt: A = barang (goods), B = jasa (services). */
export const EFAKTUR_ITEM_KINDS = ['A', 'B'] as const
export type EfakturItemKind = (typeof EFAKTUR_ITEM_KINDS)[number]

/** Generic Kode Barang/Jasa, accepted for both goods and services. */
export const EFAKTUR_GENERIC_CODE = '000000'

/** DJP "Satuan Ukur" list (UM.0034–UM.0039 added Sep 2025). */
export const EFAKTUR_UNITS: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'UM.0001', label: 'Metrik Ton' },
  { code: 'UM.0002', label: 'Wet Ton' },
  { code: 'UM.0003', label: 'Kilogram' },
  { code: 'UM.0004', label: 'Gram' },
  { code: 'UM.0005', label: 'Karat' },
  { code: 'UM.0006', label: 'Kiloliter' },
  { code: 'UM.0007', label: 'Liter' },
  { code: 'UM.0008', label: 'Barrel' },
  { code: 'UM.0009', label: 'MMBTU' },
  { code: 'UM.0010', label: 'Ampere' },
  { code: 'UM.0011', label: 'Sentimeter Kubik' },
  { code: 'UM.0012', label: 'Meter Persegi' },
  { code: 'UM.0013', label: 'Meter' },
  { code: 'UM.0014', label: 'Inci' },
  { code: 'UM.0015', label: 'Sentimeter' },
  { code: 'UM.0016', label: 'Yard' },
  { code: 'UM.0017', label: 'Lusin' },
  { code: 'UM.0018', label: 'Unit' },
  { code: 'UM.0019', label: 'Set' },
  { code: 'UM.0020', label: 'Lembar' },
  { code: 'UM.0021', label: 'Piece' },
  { code: 'UM.0022', label: 'Boks' },
  { code: 'UM.0023', label: 'Tahun' },
  { code: 'UM.0024', label: 'Bulan' },
  { code: 'UM.0025', label: 'Minggu' },
  { code: 'UM.0026', label: 'Hari' },
  { code: 'UM.0027', label: 'Jam' },
  { code: 'UM.0028', label: 'Menit' },
  { code: 'UM.0029', label: 'Persen' },
  { code: 'UM.0030', label: 'Kegiatan' },
  { code: 'UM.0031', label: 'Laporan' },
  { code: 'UM.0032', label: 'Bahan' },
  { code: 'UM.0033', label: 'Lainnya' },
  { code: 'UM.0034', label: 'Meter Kubik' },
  { code: 'UM.0035', label: 'Sentimeter Persegi' },
  { code: 'UM.0036', label: 'Drum' },
  { code: 'UM.0037', label: 'Karton' },
  { code: 'UM.0038', label: 'Kwh' },
  { code: 'UM.0039', label: 'Roll' },
]

/** "Lainnya": the unit sent when an item's unit has no DJP code. */
export const EFAKTUR_FALLBACK_UNIT = 'UM.0033'

const UNIT_CODES = new Set(EFAKTUR_UNITS.map((u) => u.code))

export function isEfakturUnitCode(code: string): boolean {
  return UNIT_CODES.has(code)
}

/** Common free-text units → DJP unit code (matched lower-cased, trimmed). */
const UOM_TO_UNIT: Record<string, string> = {
  pcs: 'UM.0021',
  pc: 'UM.0021',
  piece: 'UM.0021',
  pieces: 'UM.0021',
  buah: 'UM.0021',
  unit: 'UM.0018',
  kg: 'UM.0003',
  kilogram: 'UM.0003',
  gram: 'UM.0004',
  g: 'UM.0004',
  gr: 'UM.0004',
  ton: 'UM.0001',
  liter: 'UM.0007',
  litre: 'UM.0007',
  l: 'UM.0007',
  ltr: 'UM.0007',
  kiloliter: 'UM.0006',
  kl: 'UM.0006',
  meter: 'UM.0013',
  m: 'UM.0013',
  mtr: 'UM.0013',
  cm: 'UM.0015',
  m2: 'UM.0012',
  m3: 'UM.0034',
  box: 'UM.0022',
  boks: 'UM.0022',
  dus: 'UM.0022',
  karton: 'UM.0037',
  carton: 'UM.0037',
  ctn: 'UM.0037',
  set: 'UM.0019',
  lusin: 'UM.0017',
  dozen: 'UM.0017',
  lembar: 'UM.0020',
  sheet: 'UM.0020',
  roll: 'UM.0039',
  drum: 'UM.0036',
  jam: 'UM.0027',
  hour: 'UM.0027',
  menit: 'UM.0028',
  minute: 'UM.0028',
  hari: 'UM.0026',
  day: 'UM.0026',
  minggu: 'UM.0025',
  week: 'UM.0025',
  bulan: 'UM.0024',
  month: 'UM.0024',
  tahun: 'UM.0023',
  year: 'UM.0023',
  kwh: 'UM.0038',
}

/** DJP unit code for a free-text unit of measure, or null when unmapped. */
export function unitCodeForUom(uom: string): string | null {
  return UOM_TO_UNIT[uom.trim().toLowerCase()] ?? null
}

/**
 * Buyer identity kind (stored lower-case on the customer). Coretax's
 * BuyerDocument strings are 'TIN' / 'National ID' / 'Passport' / 'Other ID'.
 */
export const BUYER_ID_TYPES = ['tin', 'nik', 'passport', 'other'] as const
export type BuyerIdType = (typeof BUYER_ID_TYPES)[number]

export const BUYER_DOCUMENT: Record<BuyerIdType, string> = {
  tin: 'TIN',
  nik: 'National ID',
  passport: 'Passport',
  other: 'Other ID',
}

/** A buyer that is an appointed PPN collector (TrxCode 02 / 03). */
export const PPN_COLLECTOR_KINDS = ['government', 'other'] as const
export type PpnCollectorKind = (typeof PPN_COLLECTOR_KINDS)[number]

export function digitsOnly(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '')
}

/**
 * 16-digit NPWP from a 15- or 16-digit NPWP. A legacy 15-digit NPWP
 * (company / non-resident) gets one leading '0'; null for anything else.
 */
export function toNpwp16(value: string | null | undefined): string | null {
  const d = digitsOnly(value)
  if (d.length === 16) return d
  if (d.length === 15) return `0${d}`
  return null
}

/**
 * Structural NIK check: 16 digits, province 11–94, a real DDMMYY birth
 * date at positions 7–12 (day + 40 for women) and a non-zero serial.
 * Coretax still checks the NIK itself against Dukcapil.
 */
export function isPlausibleNik(value: string | null | undefined): boolean {
  const d = digitsOnly(value)
  if (d.length !== 16) return false
  const province = Number(d.slice(0, 2))
  if (province < 11 || province > 94) return false
  let day = Number(d.slice(6, 8))
  if (day > 40) day -= 40
  const month = Number(d.slice(8, 10))
  if (day < 1 || day > 31 || month < 1 || month > 12) return false
  return d.slice(12) !== '0000'
}

/** 6-digit NITKU branch suffix ('000000' = head office). */
export const NITKU_SUFFIX_RE = /^\d{6}$/
/** Full 22-digit NITKU (16-digit NPWP + 6-digit suffix). */
export const NITKU_RE = /^\d{22}$/
/** 6-digit Coretax Kode Barang/Jasa. */
export const EFAKTUR_CODE_RE = /^\d{6}$/
/** DJP country code (REF-KodeNegara: mostly ISO alpha-3, some 2-letter). */
export const COUNTRY_CODE_RE = /^[A-Z]{2,3}$/

/**
 * Countries DJP lists under a 2-letter code instead of their ISO alpha-3
 * code (which its list then lacks): typed ISO codes are mapped over.
 */
const DJP_COUNTRY_ALIASES: Record<string, string> = {
  CYP: 'CY',
  FJI: 'FJ',
  GNQ: 'GQ',
  SGS: 'GS',
  IMN: 'IM',
  JEY: 'JE',
  KIR: 'KI',
  MKD: 'MK',
  MMR: 'MM',
  PSE: 'PS',
  SLB: 'SB',
  TZA: 'TZ',
  WSM: 'WS',
  MYT: 'YT',
}

/** Upper-cased DJP country code ('' stays ''), ISO aliases mapped to DJP's. */
export function toDjpCountryCode(value: string | null | undefined): string {
  const c = (value ?? '').trim().toUpperCase()
  return DJP_COUNTRY_ALIASES[c] ?? c
}
