/**
 * Tabs: Radix-wrapped tabbed navigation.
 *
 *   default  the bar of a page. Six tabs or more share the full width; with
 *            fewer, each keeps a comfortable size and the bar ends after them.
 *   pills    a small switch inside a card.
 */
import * as TabsPrimitive from '@radix-ui/react-tabs'
import { cn } from '@renderer/lib/utils'
import { cva } from 'class-variance-authority'
import {
  type ComponentPropsWithoutRef,
  createContext,
  type ElementRef,
  forwardRef,
  type ReactNode,
  useContext,
} from 'react'

export type TabsVariant = 'default' | 'pills'

const TabsContext = createContext<{ variant: TabsVariant }>({ variant: 'default' })

export const Tabs = forwardRef<
  ElementRef<typeof TabsPrimitive.Root>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Root> & { variant?: TabsVariant }
>(({ className, variant = 'default', ...props }, ref) => (
  <TabsContext.Provider value={{ variant }}>
    <TabsPrimitive.Root ref={ref} className={cn('flex flex-col', className)} {...props} />
  </TabsContext.Provider>
))
Tabs.displayName = TabsPrimitive.Root.displayName

const tabsListVariants = cva('inline-flex items-center text-muted-foreground select-none', {
  variants: {
    variant: {
      default:
        'group/tabs h-auto w-fit max-w-full flex-wrap gap-0.5 rounded-xl border border-transparent bg-muted p-1 dark:border-border/70 dark:bg-card has-[>:nth-child(6)]:w-full',
      pills: 'h-9 rounded-lg bg-muted/60 p-1 border border-border/50 shadow-xs gap-1',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
})

export const TabsList = forwardRef<
  ElementRef<typeof TabsPrimitive.List>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.List> & { variant?: TabsVariant }
>(({ className, variant: explicitVariant, ...props }, ref) => {
  const context = useContext(TabsContext)
  const variant = explicitVariant ?? context.variant ?? 'default'

  return (
    <TabsContext.Provider value={{ variant }}>
      <TabsPrimitive.List
        ref={ref}
        className={cn(tabsListVariants({ variant }), className)}
        {...props}
      />
    </TabsContext.Provider>
  )
})
TabsList.displayName = TabsPrimitive.List.displayName

const tabsTriggerVariants = cva(
  'group inline-flex items-center justify-center gap-2 whitespace-nowrap text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 select-none [&_svg]:pointer-events-none [&_svg]:h-4 [&_svg]:w-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground/70 group-data-[state=active]:[&_svg]:text-primary',
  {
    variants: {
      variant: {
        default:
          'h-9 min-w-32 flex-auto rounded-lg px-3 text-muted-foreground hover:bg-card/60 hover:text-foreground group-has-[>:nth-child(6)]/tabs:min-w-0 data-[state=active]:bg-card data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-sm dark:hover:bg-secondary/50 dark:data-[state=active]:bg-secondary',
        pills:
          'h-7 rounded-md px-3 py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-background/50 active:scale-[0.98] data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:font-semibold data-[state=active]:shadow-xs data-[state=active]:border data-[state=active]:border-border/60',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  }
)

export const TabsTrigger = forwardRef<
  ElementRef<typeof TabsPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & { variant?: TabsVariant }
>(({ className, variant: explicitVariant, ...props }, ref) => {
  const context = useContext(TabsContext)
  const variant = explicitVariant ?? context.variant ?? 'default'

  return (
    <TabsPrimitive.Trigger
      ref={ref}
      className={cn(tabsTriggerVariants({ variant }), className)}
      {...props}
    />
  )
})
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName

export const TabsContent = forwardRef<
  ElementRef<typeof TabsPrimitive.Content>,
  ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content
    ref={ref}
    className={cn(
      'mt-4 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
      className
    )}
    {...props}
  />
))
TabsContent.displayName = TabsPrimitive.Content.displayName

/** The number of records behind a tab, next to its label. */
export function TabsBadge({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        'text-xs font-medium tabular-nums leading-none group-data-[state=active]:text-primary',
        className
      )}
    >
      {children}
    </span>
  )
}
