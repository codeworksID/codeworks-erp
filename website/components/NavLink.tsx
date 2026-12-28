'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

/** A header link that marks the page you are on. */
export function NavLink(props: { href: string; label: string }) {
  const current = usePathname() === props.href
  return (
    <Link
      href={props.href}
      aria-current={current ? 'page' : undefined}
      className="inline-flex min-h-11 items-center px-3.5 text-ink-soft underline-offset-8 transition hover:text-ink hover:underline aria-[current=page]:font-semibold aria-[current=page]:text-ink aria-[current=page]:underline"
    >
      {props.label}
    </Link>
  )
}
