/**
 * Dialog — Radix-wrapped modal. Closes on Escape and on overlay click
 * by default; parents own the open state via `<Dialog open onOpenChange>`.
 * Once something was typed, closing it that way asks first (`guard={false}`
 * for a dialog whose fields are only a search), and so does closing the window.
 */
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useOptionalT } from '@renderer/i18n/LocaleProvider'
import { cn } from '@renderer/lib/utils'
import { holdUnload } from '@renderer/state/unsaved'
import { X } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  createContext,
  type ElementRef,
  forwardRef,
  type HTMLAttributes,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react'
import { confirmAction, hasConfirmHost } from './confirm-host'

const DialogOpenContext = createContext(true)

export function Dialog({
  open,
  defaultOpen = false,
  onOpenChange,
  ...props
}: ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  const [ownOpen, setOwnOpen] = useState(defaultOpen)
  const isOpen = open ?? ownOpen
  return (
    <DialogOpenContext.Provider value={isOpen}>
      <DialogPrimitive.Root
        {...props}
        open={isOpen}
        onOpenChange={(next) => {
          setOwnOpen(next)
          onOpenChange?.(next)
        }}
      />
    </DialogOpenContext.Provider>
  )
}
export const DialogTrigger = DialogPrimitive.Trigger
export const DialogPortal = DialogPrimitive.Portal
export const DialogClose = DialogPrimitive.Close

export const DialogOverlay = forwardRef<
  ElementRef<typeof DialogPrimitive.Overlay>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      'fixed inset-0 z-50 bg-slate-950/50 duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0',
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

export const DialogContent = forwardRef<
  ElementRef<typeof DialogPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
    guard?: boolean
    /** Change it when the dialog stays open after saving: nothing is unsaved then. */
    formKey?: string | number
  }
>(({ className, children, guard = true, formKey, onInput, ...props }, ref) => {
  const t = useOptionalT()
  const typed = useRef(false)
  const closeRef = useRef<HTMLButtonElement>(null)
  const open = useContext(DialogOpenContext)

  // This component outlives the closed dialog: what was typed must not.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new formKey is a fresh form
  useEffect(() => {
    typed.current = false
    if (!open || !guard) return
    const onBeforeUnload = (e: Event) => {
      if (typed.current) holdUnload(e)
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [open, guard, formKey])

  /** Stops the close and asks first when something was typed. */
  const stopIfTyped = (e: { preventDefault: () => void }) => {
    if (!guard || !typed.current || !hasConfirmHost()) return
    e.preventDefault()
    void confirmAction({
      title: t('ui.unsaved.title'),
      body: t('ui.unsaved.dialogBody'),
      confirm: t('ui.unsaved.discard'),
      cancel: t('ui.unsaved.keep'),
    }).then((yes) => {
      if (!yes) return
      typed.current = false
      closeRef.current?.click()
    })
  }
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        className={cn(
          'fixed left-1/2 top-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg grid-cols-[minmax(0,1fr)] overflow-y-auto -translate-x-1/2 -translate-y-1/2 gap-4 border bg-card p-6 shadow-xl duration-200 ease-settle data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=open]:slide-in-from-bottom-2 rounded-xl',
          className
        )}
        {...props}
        onInput={(e) => {
          onInput?.(e)
          // Popups opened from the dialog (a list with a search) sit outside it.
          if (e.currentTarget.contains(e.target as Node)) typed.current = true
        }}
        onEscapeKeyDown={(e) => {
          props.onEscapeKeyDown?.(e)
          if (!e.defaultPrevented) stopIfTyped(e)
        }}
        onInteractOutside={(e) => {
          props.onInteractOutside?.(e)
          if (!e.defaultPrevented) stopIfTyped(e)
        }}
      >
        {children}
        <DialogPrimitive.Close
          ref={closeRef}
          onClick={stopIfTyped}
          className="absolute right-3.5 top-3.5 flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none"
        >
          <X className="h-4 w-4" />
          <span className="sr-only">{t('ui.close')}</span>
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPortal>
  )
})
DialogContent.displayName = DialogPrimitive.Content.displayName

export function DialogHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn('flex flex-col gap-1.5 text-center sm:text-left', className)} {...props} />
  )
}
DialogHeader.displayName = 'DialogHeader'

export function DialogFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex flex-col-reverse sm:flex-row sm:justify-end sm:gap-2', className)}
      {...props}
    />
  )
}
DialogFooter.displayName = 'DialogFooter'

export const DialogTitle = forwardRef<
  ElementRef<typeof DialogPrimitive.Title>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn('pr-8 text-lg font-semibold leading-tight tracking-tight', className)}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

export const DialogDescription = forwardRef<
  ElementRef<typeof DialogPrimitive.Description>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn('text-sm text-muted-foreground', className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName
