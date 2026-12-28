'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

/** Opens the page you are on in the other language. */
export function LangSwitch(props: { to: string; label: string; className: string }) {
  const rest = usePathname().split('/').slice(2).join('/')
  return (
    <Link
      href={rest ? `/${props.to}/${rest}` : `/${props.to}`}
      hrefLang={props.to}
      lang={props.to}
      className={props.className}
    >
      {props.label}
    </Link>
  )
}
