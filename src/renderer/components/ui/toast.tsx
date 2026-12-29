/**
 * Toast — Radix-wrapped ephemeral notification primitive.
 *
 * Usage:
 *   const { toast } = useToast()
 *   toast({ title: 'Saved' })
 *
 * Use sparingly. For confirmations on destructive actions prefer an
 * inline confirm dialog so the user can read the consequence before
 * committing.
 */
import * as ToastPrimitives from '@radix-ui/react-toast'
import { cn } from '@renderer/lib/utils'
import { cva, type VariantProps } from 'class-variance-authority'
import { X } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  createContext,
  type ElementRef,
  forwardRef,
  type HTMLAttributes,
  type ReactNode,
  useCallback,
  useContext,
  useState,
} from 'react'

export const ToastProvider = ToastPrimitives.Provider

export const ToastViewport = forwardRef<
  ElementRef<typeof ToastPrimitives.Viewport>,
  ComponentPropsWithoutRef<typeof ToastPrimitives.Viewport>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Viewport
    ref={ref}
    className={cn(
      // Bottom left: the right side holds the buttons of dialogs and the till.
      // Beside the side menu, not over it (AppShell sets its width).
      'fixed top-0 left-0 z-100 flex max-h-screen w-full flex-col-reverse gap-2 p-4 sm:top-auto sm:bottom-0 sm:left-(--sidebar-width,0px) sm:max-w-[380px] sm:flex-col',
      className
    )}
    {...props}
  />
))
ToastViewport.displayName = ToastPrimitives.Viewport.displayName

const toastVariants = cva(
  'group pointer-events-auto relative flex w-full items-center justify-between gap-3 overflow-hidden rounded-lg border p-4 pr-9 shadow-lg transition-transform duration-300 ease-settle before:absolute before:inset-y-0 before:left-0 before:w-1 data-[swipe=cancel]:translate-x-0 data-[swipe=end]:translate-x-(--radix-toast-swipe-end-x) data-[swipe=move]:translate-x-(--radix-toast-swipe-move-x) data-[swipe=move]:transition-none data-[state=open]:animate-in data-[state=closed]:animate-out data-[swipe=end]:animate-out data-[state=closed]:fade-out-80 data-[state=closed]:slide-out-to-left-full data-[state=open]:slide-in-from-top-full data-[state=open]:sm:slide-in-from-bottom-full',
  {
    variants: {
      variant: {
        default: 'border bg-card text-foreground before:bg-primary',
        destructive:
          'destructive group border-destructive/40 bg-card text-foreground before:bg-destructive [&_[data-toast-title]]:text-destructive dark:[&_[data-toast-title]]:text-red-400',
      },
    },
    defaultVariants: { variant: 'default' },
  }
)

export const Toast = forwardRef<
  ElementRef<typeof ToastPrimitives.Root>,
  ComponentPropsWithoutRef<typeof ToastPrimitives.Root> & VariantProps<typeof toastVariants>
>(({ className, variant, ...props }, ref) => (
  <ToastPrimitives.Root
    ref={ref}
    className={cn(toastVariants({ variant }), className)}
    {...props}
  />
))
Toast.displayName = ToastPrimitives.Root.displayName

export const ToastClose = forwardRef<
  ElementRef<typeof ToastPrimitives.Close>,
  ComponentPropsWithoutRef<typeof ToastPrimitives.Close>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Close
    ref={ref}
    toast-close=""
    className={cn(
      'absolute right-2 top-2 rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      className
    )}
    {...props}
  >
    <X className="h-4 w-4" />
  </ToastPrimitives.Close>
))
ToastClose.displayName = ToastPrimitives.Close.displayName

export const ToastTitle = forwardRef<
  ElementRef<typeof ToastPrimitives.Title>,
  ComponentPropsWithoutRef<typeof ToastPrimitives.Title>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Title
    data-toast-title=""
    ref={ref}
    className={cn('text-sm font-semibold', className)}
    {...props}
  />
))
ToastTitle.displayName = ToastPrimitives.Title.displayName

export const ToastDescription = forwardRef<
  ElementRef<typeof ToastPrimitives.Description>,
  ComponentPropsWithoutRef<typeof ToastPrimitives.Description>
>(({ className, ...props }, ref) => (
  <ToastPrimitives.Description
    ref={ref}
    className={cn('text-sm text-muted-foreground [overflow-wrap:anywhere]', className)}
    {...props}
  />
))
ToastDescription.displayName = ToastPrimitives.Description.displayName

export type ToastVariant = NonNullable<VariantProps<typeof toastVariants>['variant']>

export interface ToastItem {
  id: string
  title?: ReactNode
  description?: ReactNode
  variant?: ToastVariant
  /** Milliseconds on screen; the default is five seconds. */
  duration?: number
}

interface ToastContextValue {
  toasts: ToastItem[]
  toast: (input: Omit<ToastItem, 'id'>) => void
  dismiss: (id: string) => void
}

const ToastContext = createContext<ToastContextValue | null>(null)

export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>')
  return ctx
}

/**
 * Non-throwing variant of `useToast` for components that must keep
 * working when no provider is mounted (e.g. the ReportToolbar mounted
 * inside a page that predates the global `<ToastRoot>`). Returns null
 * when there is no provider so callers can skip the user-facing toast
 * instead of crashing.
 */
export function useOptionalToast(): ToastContextValue | null {
  return useContext(ToastContext)
}

export interface ToastRootProps {
  children?: ReactNode
}

export function ToastRoot({ children }: ToastRootProps) {
  const [toasts, setToasts] = useState<ToastItem[]>([])

  const dismiss = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const toast = useCallback((input: Omit<ToastItem, 'id'>) => {
    const id = `t-${Math.random().toString(36).slice(2, 10)}`
    setToasts((prev) => [...prev, { ...input, id }])
  }, [])

  return (
    <ToastContext.Provider value={{ toasts, toast, dismiss }}>
      <ToastProvider swipeDirection="left">
        {children}
        {toasts.map(({ id, title, description, variant, duration }) => (
          <Toast
            key={id}
            variant={variant ?? 'default'}
            {...(duration !== undefined ? { duration } : {})}
          >
            <div className="grid gap-1">
              {title && <ToastTitle>{title}</ToastTitle>}
              {description && <ToastDescription>{description}</ToastDescription>}
            </div>
            <ToastClose onClick={() => dismiss(id)} />
          </Toast>
        ))}
        <ToastViewport />
      </ToastProvider>
    </ToastContext.Provider>
  )
}

export function Toaster() {
  // Wrapper used when consumers prefer to render the toaster from a
  // specific slot. The actual toasts are emitted by `ToastRoot`.
  return null
}

// Re-export HTMLAttributes ref helper for screens that need it.
export type { HTMLAttributes }
