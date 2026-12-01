/**
 * The console's mark: a ferris wheel on a Cloudera Orange (#FF540C) tile.
 * Inline SVG so it needs no asset request and scales with its container;
 * public/favicon.svg is the same drawing.
 */
export default function BrandMark({ className = 'h-8 w-8' }) {
  return (
    <svg viewBox="0 0 32 32" className={className} role="img" aria-label="Theme Park Operations">
      <rect width="32" height="32" rx="7" fill="#FF540C" />
      <g fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round">
        <circle cx="16" cy="14" r="8" />
        <path d="M16 6v16M8 14h16M10.3 8.3l11.4 11.4M21.7 8.3 10.3 19.7" />
        <path d="M12 26l4-4 4 4" />
      </g>
      <circle cx="16" cy="14" r="2" fill="#fff" />
    </svg>
  )
}
