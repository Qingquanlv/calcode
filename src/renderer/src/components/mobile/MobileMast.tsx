import { useId, type ReactNode } from 'react'

export function MobileMast({
  title,
  scene = 'none',
  children,
  progress
}: {
  title: string
  scene?: 'calcode' | 'none'
  children: ReactNode
  progress?: ReactNode
}) {
  const gradId = useId()
  const showArt = scene === 'calcode'
  return (
    <section
      className={
        progress
          ? 'mast'
          : showArt
            ? 'mast smallmast'
            : 'mast smallmast plainmast'
      }
    >
      {showArt && (
        <svg
          className="art"
          data-mast-scene="calcode"
          aria-hidden="true"
          viewBox="0 0 280 112"
          preserveAspectRatio="xMaxYMid meet"
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="var(--paper)" stopOpacity="0.96" />
              <stop offset="100%" stopColor="var(--cloud)" stopOpacity="0.88" />
            </linearGradient>
          </defs>
          {/* Soft ambient backdrop */}
          <circle cx="228" cy="48" r="52" fill="var(--brand)" fillOpacity="0.09" />
          <circle cx="170" cy="72" r="26" fill="var(--sun)" fillOpacity="0.22" />
          {/* Back Code Card (slightly tilted) */}
          <g transform="translate(178 16) rotate(5)">
            <rect
              x="0"
              y="0"
              width="84"
              height="62"
              rx="10"
              fill="var(--paper)"
              fillOpacity="0.86"
              stroke="var(--brand)"
              strokeOpacity="0.22"
              strokeWidth="1.2"
            />
            <circle cx="10" cy="10" r="2.2" fill="var(--brand)" fillOpacity="0.35" />
            <circle cx="17" cy="10" r="2.2" fill="var(--violet)" fillOpacity="0.35" />
            <circle cx="24" cy="10" r="2.2" fill="var(--teal)" fillOpacity="0.45" />
            <rect x="10" y="21" width="24" height="4" rx="2" fill="var(--brand)" fillOpacity="0.65" />
            <rect x="38" y="21" width="32" height="4" rx="2" fill="var(--sub)" fillOpacity="0.28" />
            <rect x="16" y="31" width="46" height="4" rx="2" fill="var(--violet)" fillOpacity="0.5" />
            <rect x="16" y="41" width="34" height="4" rx="2" fill="var(--teal)" fillOpacity="0.55" />
            <rect x="10" y="50" width="22" height="4" rx="2" fill="var(--sub)" fillOpacity="0.25" />
          </g>
          {/* Front Calendar Card */}
          <g transform="translate(124 28) rotate(-4)">
            <rect
              x="0"
              y="0"
              width="76"
              height="62"
              rx="11"
              fill={`url(#${gradId})`}
              stroke="var(--brand)"
              strokeOpacity="0.3"
              strokeWidth="1.2"
            />
            <path
              d="M0 11 A11 11 0 0 1 11 0 H65 A11 11 0 0 1 76 11 V18 H0 Z"
              fill="var(--solid)"
              fillOpacity="0.88"
            />
            <rect x="16" y="-3" width="4" height="8" rx="2" fill="var(--brand)" />
            <rect x="56" y="-3" width="4" height="8" rx="2" fill="var(--brand)" />
            <rect x="9" y="25" width="26" height="9" rx="4" fill="var(--brand)" fillOpacity="0.2" />
            <rect x="39" y="25" width="28" height="9" rx="4" fill="var(--violet)" fillOpacity="0.24" />
            <rect x="9" y="38" width="44" height="9" rx="4" fill="var(--solid)" fillOpacity="0.78" />
            <rect x="9" y="50" width="20" height="6" rx="3" fill="var(--teal)" fillOpacity="0.4" />
          </g>
          {/* Floating check badge */}
          <g transform="translate(244 70)">
            <circle cx="0" cy="0" r="11" fill="var(--teal)" fillOpacity="0.92" />
            <path
              d="M-4.5 0.2 L-1.4 3.4 L4.8 -3"
              fill="none"
              stroke="#ffffff"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
        </svg>
      )}
      <h1>{title}</h1>
      {children}
      {progress}
    </section>
  )
}
