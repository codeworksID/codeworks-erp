/**
 * Scanner status on the till: a button with the scanner's name and whether
 * it is plugged in, and a dialog to test it or pick another device.
 */
import { Button } from '@renderer/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@renderer/components/ui/dialog'
import { Input } from '@renderer/components/ui/input'
import { useT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import type { PosDeviceInfo } from '@shared/ipc-modules/pos'
import { Check, ScanBarcode } from 'lucide-react'
import { useCallback, useState } from 'react'
import { type Scanner, type ScannerState, useScanDetector } from './useScanner'

const DOT: Record<ScannerState, string> = {
  connected: 'bg-emerald-500',
  disconnected: 'bg-destructive',
  none: 'bg-muted-foreground/50',
  unknown: 'bg-muted-foreground/50',
}

const clock = (at: Date) =>
  at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function ScannerStatus({
  scanner,
  onClosed,
}: {
  scanner: Scanner
  /** Runs instead of focusing the button again, so the next scan lands right. */
  onClosed?: () => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const { state, chosen, lastScanAt } = scanner
  const name = chosen?.name ?? t('pos.scanner.title')
  // Without a known device, a scan still proves that one works.
  const works = lastScanAt !== null && (state === 'none' || state === 'unknown')
  const text =
    state === 'connected' || state === 'disconnected'
      ? `${name} · ${t(`pos.scanner.${state}`)}`
      : t(works ? 'pos.scanner.working' : `pos.scanner.${state}`)

  return (
    <>
      <Button
        type="button"
        variant="outline"
        className="max-w-72 gap-2"
        onClick={() => setOpen(true)}
        data-testid="pos-scanner"
        data-state={state}
      >
        <ScanBarcode className="size-4 shrink-0" aria-hidden />
        <span className="truncate" role="status">
          {text}
        </span>
        <span
          aria-hidden
          className={cn('size-2 shrink-0 rounded-full', works ? DOT.connected : DOT[state])}
        />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          // The field only shows what the scanner sends.
          guard={false}
          data-testid="pos-scanner-dialog"
          onCloseAutoFocus={(e) => {
            if (!onClosed) return
            e.preventDefault()
            onClosed()
          }}
        >
          {open && <ScannerDialogBody scanner={scanner} statusText={text} />}
        </DialogContent>
      </Dialog>
    </>
  )
}

function ScannerDialogBody({ scanner, statusText }: { scanner: Scanner; statusText: string }) {
  const t = useT()
  const { state, chosen, devices, newIds, lastScanAt, choose, markScan } = scanner
  const [test, setTest] = useState('')
  const [received, setReceived] = useState<{ code: string; scanned: boolean } | null>(null)
  const [fast, setFast] = useState(false)
  const onScan = useCallback(() => {
    setFast(true)
    markScan()
  }, [markScan])
  const onKeyDown = useScanDetector(onScan)

  const label = (d: PosDeviceInfo) => d.name ?? t('pos.scanner.unnamed', { id: d.id })

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t('pos.scanner.title')}</DialogTitle>
        <DialogDescription>
          {statusText}
          {lastScanAt && ` · ${t('pos.scanner.lastScan', { time: clock(lastScanAt) })}`}
        </DialogDescription>
      </DialogHeader>

      {state === 'disconnected' && (
        <p className="text-sm text-destructive">{t('pos.scanner.reconnect')}</p>
      )}

      <form
        className="space-y-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          if (test.trim()) setReceived({ code: test.trim(), scanned: fast })
          setTest('')
          setFast(false)
        }}
      >
        <label htmlFor="pos-scanner-test" className="text-sm font-medium">
          {t('pos.scanner.test')}
        </label>
        <Input
          id="pos-scanner-test"
          autoFocus
          autoComplete="off"
          value={test}
          onChange={(e) => setTest(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t('pos.scanner.testPlaceholder')}
          data-testid="pos-scanner-test"
        />
        <p className="min-h-5 text-sm" role="status" data-testid="pos-scanner-result">
          {received &&
            t(received.scanned ? 'pos.scanner.testOk' : 'pos.scanner.testTyped', {
              code: received.code,
            })}
          {!received && <span className="text-muted-foreground">{t('pos.scanner.testHint')}</span>}
        </p>
      </form>

      {state !== 'unknown' && (
        <div className="space-y-1.5">
          <h3 className="text-sm font-medium">{t('pos.scanner.devices')}</h3>
          <p className="text-sm text-muted-foreground">{t('pos.scanner.devicesHint')}</p>
          <ul className="max-h-56 divide-y overflow-y-auto rounded-md border">
            {devices.length === 0 && (
              <li className="p-3 text-sm text-muted-foreground">{t('pos.scanner.noDevices')}</li>
            )}
            {devices.map((d) => {
              const selected = d.id === chosen?.id
              return (
                <li key={d.id}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    className={cn(
                      'flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50',
                      selected && 'text-primary'
                    )}
                    onClick={() => choose({ id: d.id, name: d.name })}
                    data-testid={`pos-scanner-device-${d.id}`}
                  >
                    <span className="min-w-0 flex-1 truncate">{label(d)}</span>
                    {newIds.has(d.id) && (
                      <span className="text-xs text-muted-foreground">{t('pos.scanner.new')}</span>
                    )}
                    <span className="text-xs text-muted-foreground">
                      {d.connection === 'usb' ? 'USB' : 'Bluetooth'}
                    </span>
                    <Check
                      aria-hidden
                      className={cn('size-4 shrink-0', !selected && 'invisible')}
                    />
                  </button>
                </li>
              )
            })}
          </ul>
          {/* A recognised scanner would be picked again at once. */}
          {chosen && !devices.some((d) => d.id === chosen.id && d.likelyScanner) && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => choose(null)}
              data-testid="pos-scanner-forget"
            >
              {t('pos.scanner.forget')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}
