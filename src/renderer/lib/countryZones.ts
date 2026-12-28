/**
 * Static default time zone for the 16 preset countries (design D4) and a few
 * more. Any other country falls back to UTC.
 */
const COUNTRY_ZONES: Readonly<Record<string, string>> = {
  ID: 'Asia/Jakarta',
  SG: 'Asia/Singapore',
  MY: 'Asia/Kuala_Lumpur',
  PH: 'Asia/Manila',
  TH: 'Asia/Bangkok',
  VN: 'Asia/Ho_Chi_Minh',
  AU: 'Australia/Sydney',
  NZ: 'Pacific/Auckland',
  IN: 'Asia/Kolkata',
  GB: 'Europe/London',
  IE: 'Europe/Dublin',
  DE: 'Europe/Berlin',
  FR: 'Europe/Paris',
  NL: 'Europe/Amsterdam',
  US: 'America/New_York',
  CA: 'America/Toronto',
  // Not presets, but one zone covers (nearly) everyone there.
  AT: 'Europe/Vienna',
  BE: 'Europe/Brussels',
  BR: 'America/Sao_Paulo',
  CH: 'Europe/Zurich',
  CN: 'Asia/Shanghai',
  ES: 'Europe/Madrid',
  HK: 'Asia/Hong_Kong',
  IT: 'Europe/Rome',
  JP: 'Asia/Tokyo',
  KR: 'Asia/Seoul',
  MX: 'America/Mexico_City',
  PT: 'Europe/Lisbon',
  TW: 'Asia/Taipei',
}

export function countryTimeZone(country: string): string {
  return COUNTRY_ZONES[country.toUpperCase()] ?? 'UTC'
}

/** Zones that name a preset country without being its default. */
const OTHER_ZONES: Readonly<Record<string, string>> = {
  'Asia/Pontianak': 'ID',
  'Asia/Makassar': 'ID',
  'Asia/Jayapura': 'ID',
  'Asia/Calcutta': 'IN',
  'Asia/Saigon': 'VN',
  'Australia/Melbourne': 'AU',
  'Australia/Brisbane': 'AU',
  'Australia/Perth': 'AU',
  'Australia/Adelaide': 'AU',
  'America/Vancouver': 'CA',
  'America/Chicago': 'US',
  'America/Denver': 'US',
  'America/Los_Angeles': 'US',
  'America/Phoenix': 'US',
}

/** The zone this computer is set to. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** The country this computer is probably in; setup starts from it. */
export function deviceCountry(): string {
  const zone = deviceTimeZone()
  const preset = Object.entries(COUNTRY_ZONES).find(([, z]) => z === zone)
  return preset?.[0] ?? OTHER_ZONES[zone] ?? 'US'
}

/** Every zone the runtime knows, plus `include` (UTC is not always listed). */
export function timeZoneNames(include: string): string[] {
  const names = new Set(Intl.supportedValuesOf('timeZone'))
  names.add('UTC')
  names.add(include)
  return [...names].sort()
}
