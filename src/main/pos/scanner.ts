/**
 * Barcode scanners plugged into this computer (`pos:scannerStatus`).
 *
 * A till scanner works as a keyboard, so Windows lists it with the other
 * keyboards. The keyboard driver's own list holds only what is plugged in
 * right now and takes a few milliseconds to read, so the till can ask every
 * few seconds. The product name needs a slower lookup: it runs once per
 * device in the background, and the name is there on a later call.
 *
 * Windows does not say "this keyboard is a scanner". `likelyScanner` is a
 * guess from the maker or the product name; the cashier can pick another.
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'

export interface InputDevice {
  /** `VVVV:PPPP`, the USB vendor and product number. */
  id: string
  connection: 'usb' | 'bluetooth'
  /** What the device calls itself; null while unknown. */
  name: string | null
  likelyScanner: boolean
}

export interface ScannerStatus {
  /** False where the devices cannot be listed (not Windows, or it failed). */
  supported: boolean
  devices: InputDevice[]
}

const LIST_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\kbdhid\\Enum'
const LIST_TIMEOUT_MS = 5_000
const NAME_TIMEOUT_MS = 20_000

/** USB vendor numbers of barcode scanner makers, with the brand people know. */
const SCANNER_MAKERS: Readonly<Record<string, string>> = {
  '0536': 'Honeywell',
  '05E0': 'Zebra',
  '05F9': 'Datalogic',
  '065A': 'Opticon',
  '076D': 'Denso',
  '0C2E': 'Honeywell',
  '1EAB': 'Newland',
}

const SCANNER_NAME = /bar\s?code|scanner/i

/** Read the devices out of `reg query` text, each once, in a fixed order. */
export function parseKeyboardList(text: string): Array<Pick<InputDevice, 'id' | 'connection'>> {
  const found = new Map<string, InputDevice['connection']>()
  for (const line of text.split(/\r?\n/)) {
    const usb = /HID\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})/i.exec(line)
    const bluetooth = /_VID&[0-9A-F]{4}([0-9A-F]{4})_PID&([0-9A-F]{4})/i.exec(line)
    const hit = usb ?? bluetooth
    if (!hit) continue
    const id = `${hit[1]}:${hit[2]}`.toUpperCase()
    if (!found.has(id)) found.set(id, usb ? 'usb' : 'bluetooth')
  }
  return [...found]
    .map(([id, connection]) => ({ id, connection }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** Add the name and the guess. A maker's name stands in for a missing one. */
export function describeDevice(
  device: Pick<InputDevice, 'id' | 'connection'>,
  productName: string | null
): InputDevice {
  const maker = SCANNER_MAKERS[device.id.slice(0, 4)]
  return {
    ...device,
    name: productName ?? maker ?? null,
    likelyScanner: maker !== undefined || (productName !== null && SCANNER_NAME.test(productName)),
  }
}

function run(file: string, args: string[], timeout: number): Promise<string> {
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  return new Promise((resolve, reject) => {
    execFile(join(system32, file), args, { timeout, windowsHide: true }, (err, stdout) =>
      err ? reject(err) : resolve(stdout)
    )
  })
}

/** Product names by device id; null while looking, or when there is none. */
const names = new Map<string, string | null>()

function lookUpName(id: string): void {
  names.set(id, null)
  // `id` is eight hex digits and a colon (parseKeyboardList), safe to embed.
  const path = `USB\\VID_${id.slice(0, 4)}&PID_${id.slice(5)}\\*`
  const script =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8;' +
    `Get-PnpDevice -PresentOnly -InstanceId '${path}' | Select-Object -First 1 | ` +
    "Get-PnpDeviceProperty -KeyName 'DEVPKEY_Device_BusReportedDeviceDesc' | ForEach-Object Data"
  run(
    'WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    NAME_TIMEOUT_MS
  ).then(
    (out) => names.set(id, out.trim().slice(0, 100) || null),
    () => undefined
  )
}

export async function scannerStatus(): Promise<ScannerStatus> {
  if (process.platform !== 'win32') return { supported: false, devices: [] }
  let text: string
  try {
    text = await run('reg.exe', ['query', LIST_KEY], LIST_TIMEOUT_MS)
  } catch {
    return { supported: false, devices: [] }
  }
  const devices = parseKeyboardList(text).map((device) => {
    if (device.connection === 'usb' && !names.has(device.id)) lookUpName(device.id)
    return describeDevice(device, names.get(device.id) ?? null)
  })
  return { supported: true, devices }
}
