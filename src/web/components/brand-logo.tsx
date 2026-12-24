import { useId } from "react"

export function BrandLogo({
  className = "size-6 shrink-0",
  label,
}: {
  className?: string
  label?: string
}) {
  const uid = useId().replace(/:/g, "")
  const bgId = `fgm-bg-${uid}`
  const tileId = `fgm-tile-${uid}`

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <defs>
        <linearGradient id={bgId} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFAE24" />
          <stop offset="52%" stopColor="#F69A24" />
          <stop offset="100%" stopColor="#E57A08" />
        </linearGradient>
        <clipPath id={tileId}>
          <rect x="5" y="5" width="54" height="54" rx="12.5" />
        </clipPath>
      </defs>
      <g clipPath={`url(#${tileId})`}>
        <rect x="5" y="5" width="54" height="54" fill={`url(#${bgId})`} />
        <path d="M5 35 L59 13 L59 59 L5 59 Z" fill="#E87D07" fillOpacity="0.22" />
        <path d="M27 59 L59 29 L59 59 Z" fill="#D46600" fillOpacity="0.18" />
        <path d="M5 5 L42 5 L5 31 Z" fill="#FFC93C" fillOpacity="0.22" />
      </g>
      <rect x="16" y="17" width="16" height="13" rx="2.6" stroke="#FFFFFF" strokeWidth="4" />
      <rect x="14" y="36.5" width="14.5" height="12.5" rx="3.8" fill="#FFF3D1" fillOpacity="0.88" />
      <rect x="32.5" y="36.5" width="17.5" height="12.5" rx="3.8" fill="#FFFFFF" />
      <path
        d="M43.5 14.8 C44.65 21.85 44.65 21.85 51.7 23 C44.65 24.15 44.65 24.15 43.5 31.2 C42.35 24.15 42.35 24.15 35.3 23 C42.35 21.85 42.35 21.85 43.5 14.8 Z"
        fill="#FFFFFF"
      />
    </svg>
  )
}
