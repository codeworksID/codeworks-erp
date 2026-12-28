import Image from 'next/image'

/**
 * A product screenshot in a plain hairline frame. A whole 1600 px screen is
 * unreadable on a phone, so below `sm` it shows a close-up of the page content
 * instead (the sidebar and top bar are cut off).
 */
export function Shot(props: {
  src: string
  alt: string
  priority?: boolean
  className?: string
  /** What the phone close-up shows: a normal page, or the form of the first-run setup. */
  focus?: 'page' | 'setup'
  /** Width on large screens, for the browser's choice of image size. */
  sizes?: string
}) {
  return (
    <div
      className={`aspect-[5/4] overflow-hidden rounded-xl border border-black/10 bg-white shadow-[0_24px_60px_-36px_rgba(0,0,0,0.4)] sm:aspect-auto ${props.className ?? ''}`}
    >
      <Image
        src={props.src}
        alt={props.alt}
        width={1600}
        height={856}
        priority={props.priority ?? false}
        fetchPriority={props.priority ? 'high' : 'auto'}
        className={`h-auto w-[270%] max-w-none sm:m-0 sm:w-full ${props.focus === 'setup' ? 'mt-[-30%] ml-[-163%]' : 'mt-[-10.5%] ml-[-37%]'}`}
        sizes={`(min-width: 1152px) ${props.sizes ?? '1120px'}, (min-width: 640px) 100vw, 270vw`}
      />
    </div>
  )
}
