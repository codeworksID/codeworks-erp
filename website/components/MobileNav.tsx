'use client'

import Link from 'next/link'
import { useEffect, useId, useRef, useState } from 'react'
import { LangSwitch } from './LangSwitch'

type NavLink = { href: string; label: string }

/** The header links for screens below `md`, behind a labelled Menu button. */
export function MobileNav(props: {
  label: string
  links: NavLink[]
  language: { to: string; label: string }
}) {
  const [open, setOpen] = useState(false)
  const panelId = useId()
  const buttonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      setOpen(false)
      buttonRef.current?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  return (
    <div className="md:hidden">
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-outline !px-4 text-sm"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((o) => !o)}
        data-testid="mobile-menu-button"
      >
        {props.label}
      </button>
      {open && (
        <nav
          id={panelId}
          aria-label={props.label}
          className="menu-enter absolute inset-x-0 top-full border-b border-line bg-paper px-4 pb-2"
          data-testid="mobile-menu"
        >
          <ul className="divide-y divide-line">
            {props.links.map((l) => (
              <li key={l.href}>
                <Link
                  href={l.href}
                  onClick={() => setOpen(false)}
                  className="flex min-h-12 items-center text-ink-soft hover:text-ink"
                >
                  {l.label}
                </Link>
              </li>
            ))}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: closes the menu after the link inside is used */}
            <li onClick={() => setOpen(false)}>
              <LangSwitch
                to={props.language.to}
                label={props.language.label}
                className="flex min-h-12 items-center text-ink-soft hover:text-ink"
              />
            </li>
          </ul>
        </nav>
      )}
    </div>
  )
}
