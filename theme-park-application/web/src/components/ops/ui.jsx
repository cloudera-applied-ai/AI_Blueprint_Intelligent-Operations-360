import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'

/**
 * Building blocks for the operations console.
 *
 * Dark, dense and dependency-free: the console is the default route, so it
 * draws its sparklines as inline SVG rather than pulling in recharts, which
 * keeps the first page load to the shell and this page.
 */

export const STATUS_STYLES = {
  ok: { dot: 'bg-emerald-500', text: 'text-emerald-600', ring: 'border-emerald-500/30', label: 'OK' },
  warn: { dot: 'bg-amber-400', text: 'text-amber-700', ring: 'border-amber-400/40', label: 'WARN' },
  crit: { dot: 'bg-red-500', text: 'text-red-600', ring: 'border-red-500/50', label: 'CRIT' },
  off: { dot: 'bg-slate-400', text: 'text-slate-600', ring: 'border-slate-300', label: 'OFF' },
}

export const SEVERITY_STYLES = {
  CRITICAL: 'bg-red-500/15 text-red-700 border-red-500/40',
  HIGH: 'bg-orange-500/15 text-orange-700 border-orange-500/40',
  MEDIUM: 'bg-amber-400/10 text-amber-800 border-amber-400/30',
  LOW: 'bg-slate-500/10 text-slate-700 border-slate-400',
}

const nf = new Intl.NumberFormat('en-US')
const nf1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

export const fmt = {
  num: (v) => (v == null ? '—' : nf.format(Math.round(v))),
  dec: (v) => (v == null ? '—' : nf1.format(v)),
  money: (v) => (v == null ? '—' : money.format(v)),
  pct: (v) => (v == null ? '—' : `${nf1.format(v)}%`),
  label: (v) => String(v || '').replace(/_/g, ' '),
  /** Compact duration: 42s, 7m, 3h, 8d. */
  age: (seconds) => {
    if (seconds == null) return '—'
    const s = Math.max(0, Math.round(seconds))
    if (s < 60) return `${s}s`
    if (s < 3600) return `${Math.floor(s / 60)}m`
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
    return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`
  },
  clock: (v) => (v ? new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—'),
}

/** Re-renders itself once a second; nothing else on the page has to. */
export function Ago({ at, suffix = ' ago', className = '' }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  if (!at) return <span className={className}>—</span>
  return <span className={className}>{fmt.age((now - new Date(at).getTime()) / 1000)}{suffix}</span>
}

export function StatusDot({ status, pulse = false }) {
  const s = STATUS_STYLES[status] || STATUS_STYLES.off
  return (
    <span className="relative inline-flex h-2.5 w-2.5 shrink-0">
      {pulse && status === 'crit' && <span className={`absolute inline-flex h-full w-full rounded-full ${s.dot} opacity-60 animate-ping`} />}
      <span className={`relative inline-flex h-2.5 w-2.5 rounded-full ${s.dot}`} />
    </span>
  )
}

export function StatusPill({ status }) {
  const s = STATUS_STYLES[status] || STATUS_STYLES.off
  return (
    <span className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${s.ring} ${s.text}`}>
      <StatusDot status={status} pulse />
      {s.label}
    </span>
  )
}

export function Panel({ title, right = null, children, className = '', bodyClassName = 'p-3' }) {
  return (
    <section className={`min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm ${className}`}>
      <header className="flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h2>
        {right}
      </header>
      <div className={bodyClassName}>{children}</div>
    </section>
  )
}

/** Rendered in place of a section the server could not produce. */
export function SectionError({ section }) {
  return (
    <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">
      Unavailable: {section?.error || 'no data'}
    </p>
  )
}

/**
 * A 24-point sparkline as inline SVG. `points` is [{ value }]; the line scales
 * to its own max so shape, not magnitude, is what reads at this size.
 */
export function Sparkline({ points, color = '#0284c7', height = 28 }) {
  const values = (points || []).map((p) => Number(p.value) || 0)
  if (values.length < 2) return <div style={{ height }} />
  const max = Math.max(...values, 1)
  const w = 100
  const step = w / (values.length - 1)
  const y = (v) => height - 2 - (v / max) * (height - 4)
  const line = values.map((v, i) => `${(i * step).toFixed(2)},${y(v).toFixed(2)}`).join(' ')
  return (
    <svg viewBox={`0 0 ${w} ${height}`} preserveAspectRatio="none" className="w-full" style={{ height }} aria-hidden="true">
      <polygon points={`0,${height} ${line} ${w},${height}`} fill={color} opacity="0.15" />
      <polyline points={line} fill="none" stroke={color} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  )
}

export function KpiTile({ label, value, sub = null, status = null, spark = null, sparkColor, to = null }) {
  const s = status ? STATUS_STYLES[status] : null
  const body = (
    <div className={`h-full rounded-lg border bg-white shadow-sm px-3 py-2.5 transition-colors ${s ? s.ring : 'border-slate-200'} ${to ? 'hover:bg-slate-200/70' : ''}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="truncate text-[11px] font-medium uppercase tracking-wider text-slate-600">{label}</p>
        {status && <StatusDot status={status} />}
      </div>
      <p className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-950">{value}</p>
      {sub && <p className="truncate text-xs text-slate-600" title={typeof sub === 'string' ? sub : undefined}>{sub}</p>}
      {spark && <div className="mt-1.5"><Sparkline points={spark} color={sparkColor} /></div>}
    </div>
  )
  return to ? <Link to={to} className="block min-w-0">{body}</Link> : <div className="min-w-0">{body}</div>
}
