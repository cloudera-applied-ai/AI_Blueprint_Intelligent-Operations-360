import { TrendingUp, TrendingDown, Minus, Loader2 } from 'lucide-react'
import { SEVERITY_STYLES } from '../ops/ui'

/**
 * Shared building blocks for the Park 360 persona views, in the operations
 * console's dark theme: the same panel chrome, tile shape and mono numerals as
 * components/ops/ui.jsx, plus the recharts styling every view shares.
 */

// Series palette: brand orange first, then Cloudera indigo, then the rest.
export const CHART_COLORS = ['#ff540c', '#2563eb', '#22c55e', '#f59e0b', '#0284c7', '#0d9488', '#93c5fd', '#ffa372', '#14b8a6', '#a1a1aa']
export const SEVERITY_COLORS = { CRITICAL: '#ef4444', HIGH: '#f97316', MEDIUM: '#f59e0b', LOW: '#71717a' }

/** Recharts props for dark surfaces; spread onto the matching component. */
export const chart = {
  grid: { strokeDasharray: '3 3', stroke: '#e4e4e7', vertical: false },
  gridV: { strokeDasharray: '3 3', stroke: '#e4e4e7', horizontal: false },
  axis: { tick: { fill: '#52525b', fontSize: 11 }, stroke: '#d1d1d6', tickLine: false },
  tooltip: {
    contentStyle: { background: '#ffffff', border: '1px solid #e4e4e7', color: '#18181b', borderRadius: 6, fontSize: 12 },
    labelStyle: { color: '#18181b', fontWeight: 600 },
    cursor: { fill: 'rgba(0, 0, 0, 0.04)', stroke: '#d1d1d6' },
  },
  legend: { wrapperStyle: { fontSize: 11, color: '#52525b' }, iconSize: 8 },
}

const nf = new Intl.NumberFormat('en-US')
const nf1 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 })
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 })

export const fmt = {
  num: (v) => (v == null ? '—' : nf.format(Math.round(v))),
  dec: (v) => (v == null ? '—' : nf1.format(v)),
  money: (v) => (v == null ? '—' : money.format(v)),
  pct: (v) => (v == null ? '—' : `${nf1.format(v)}%`),
  day: (v) => (v ? String(v).slice(5, 10) : ''),
  /** Compact local time for tight columns: 10-15 17:07. */
  short: (v) => {
    if (!v) return '—'
    const d = new Date(v)
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  },
  time: (v) => (v ? new Date(v).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'),
  label: (v) => String(v || '').replace(/_/g, ' '),
}

/** Same chrome as the ops console Panel, with an optional subtitle under the title. */
export function Panel({ title, subtitle, children, className = '', actions = null, bodyClassName = 'p-3' }) {
  return (
    <section className={`min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <div className="min-w-0">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h2>
          {subtitle && <p className="mt-0.5 text-[11px] leading-snug text-slate-500">{subtitle}</p>}
        </div>
        {actions}
      </header>
      <div className={bodyClassName}>{children}</div>
    </section>
  )
}

const TONE_RING = {
  neutral: 'border-slate-200',
  good: 'border-emerald-500/30',
  warn: 'border-amber-400/40',
  bad: 'border-red-500/50',
}
const TONE_DOT = { good: 'bg-emerald-500', warn: 'bg-amber-400', bad: 'bg-red-500' }

/**
 * A headline number. `delta` is the server's { changePercent, direction } shape;
 * `goodWhen` says which direction is good news, since more incidents is bad and
 * more revenue is not.
 */
export function Kpi({ label, value, delta = null, goodWhen = 'up', hint = null, tone = 'neutral' }) {
  return (
    <div className={`min-w-0 rounded-lg border bg-white shadow-sm px-3 py-2.5 ${TONE_RING[tone] || TONE_RING.neutral}`}>
      <div className="flex items-center justify-between gap-2">
        {/* `icon` is accepted for compatibility; tiles match the ops console and carry no icon. */}
        <p className="truncate text-[11px] font-medium uppercase tracking-wider text-slate-600" title={label}>{label}</p>
        {TONE_DOT[tone] && <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${TONE_DOT[tone]}`} aria-hidden="true" />}
      </div>
      <div className="mt-1 flex flex-wrap items-baseline gap-x-2">
        <p className="font-mono text-2xl font-semibold tabular-nums text-slate-950">{value}</p>
        {delta && <DeltaBadge delta={delta} goodWhen={goodWhen} />}
      </div>
      {hint && <p className="truncate text-xs text-slate-600" title={hint}>{hint}</p>}
    </div>
  )
}

export function DeltaBadge({ delta, goodWhen = 'up' }) {
  const { direction, changePercent } = delta
  const Icon = direction === 'up' ? TrendingUp : direction === 'down' ? TrendingDown : Minus
  const good = direction === 'flat' ? null : direction === goodWhen
  const color = good == null ? 'text-slate-600' : good ? 'text-emerald-600' : 'text-red-600'
  return (
    <span className={`inline-flex items-center gap-0.5 font-mono text-[11px] font-medium tabular-nums ${color}`} title="vs previous period of the same length">
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {changePercent > 0 ? '+' : ''}{fmt.dec(changePercent)}%
    </span>
  )
}

export function SeverityPill({ severity }) {
  return (
    <span className={`inline-block w-[4.5rem] rounded border px-1.5 py-0.5 text-center font-mono text-[10px] font-semibold ${SEVERITY_STYLES[severity] || SEVERITY_STYLES.LOW}`}>
      {severity}
    </span>
  )
}

export function StatusPill({ ok, okLabel = 'OK', badLabel = 'Attention', unknownLabel = 'No data' }) {
  const base = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase'
  if (ok == null) {
    return <span className={`${base} border-slate-300 text-slate-600`}><span className="h-1.5 w-1.5 rounded-full bg-slate-400" />{unknownLabel}</span>
  }
  return ok
    ? <span className={`${base} border-emerald-500/30 text-emerald-600`}><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />{okLabel}</span>
    : <span className={`${base} border-red-500/40 bg-red-500/10 text-red-700`}><span className="h-1.5 w-1.5 rounded-full bg-red-500" />{badLabel}</span>
}

/**
 * Dense table: `columns` is [{ key, label, render?, align?, className? }].
 * Right-aligned columns are numeric and render in tabular mono.
 */
export function Table({ columns, rows, empty = 'No data for this period', maxHeight = 'max-h-96' }) {
  if (!rows || rows.length === 0) return <Empty message={empty} />
  return (
    <div className={`overflow-auto scrollbar-thin ${maxHeight}`}>
      <table className="min-w-full text-xs">
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr className="border-b border-slate-200">
            {columns.map((c) => (
              <th key={c.key} scope="col" className={`whitespace-nowrap px-3 py-1.5 text-[10px] font-medium uppercase tracking-wider text-slate-500 ${c.align === 'right' ? 'text-right' : 'text-left'} ${c.className || ''}`}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {rows.map((row, i) => (
            <tr key={`${row.id || row.deviceId || ''}:${i}`} className="hover:bg-slate-200/40">
              {columns.map((c) => (
                <td key={c.key} className={`px-3 py-1.5 text-slate-800 ${c.align === 'right' ? 'whitespace-nowrap text-right font-mono tabular-nums' : ''} ${c.className || ''}`}>
                  {c.render ? c.render(row) : row[c.key]}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function Empty({ message = 'No data for this period' }) {
  return <p className="py-6 text-center text-xs text-slate-500">{message}</p>
}

/** Horizontal score bar, 0-100, coloured by band. */
export function ScoreBar({ score }) {
  const color = score >= 85 ? 'bg-emerald-500' : score >= 70 ? 'bg-amber-400' : 'bg-red-500'
  const text = score >= 85 ? 'text-slate-800' : score >= 70 ? 'text-amber-700' : 'text-red-700'
  return (
    <div className="flex min-w-[7rem] items-center gap-2">
      <div className="h-1.5 flex-1 overflow-hidden rounded bg-slate-200" role="meter" aria-valuenow={score} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full ${color}`} style={{ width: `${score}%` }} />
      </div>
      <span className={`w-7 text-right font-mono text-xs font-semibold tabular-nums ${text}`}>{score}</span>
    </div>
  )
}

/** Count chips per severity, worst first; zero counts are dimmed, not hidden. */
export function SeverityCounts({ counts, label = null }) {
  return (
    <div className="grid grid-cols-4 gap-1 text-center">
      {['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].map((k) => {
        const n = counts?.[k] || 0
        return (
          <div key={k} className={`rounded border px-1 py-1 ${n ? SEVERITY_STYLES[k] : 'border-slate-200 text-slate-400'}`}>
            <p className="font-mono text-base font-semibold tabular-nums">{fmt.num(n)}</p>
            <p className="text-[9px] uppercase tracking-wide opacity-80">{k}</p>
          </div>
        )
      })}
      {label && <p className="col-span-4 text-left text-[11px] text-slate-500">{label}</p>}
    </div>
  )
}

export function LoadingState({ label = 'Loading' }) {
  return (
    <div className="flex items-center justify-center gap-2 py-24 font-mono text-sm text-slate-600">
      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> {label}…
    </div>
  )
}

export function ErrorState({ error }) {
  return (
    <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-700">
      <p className="font-semibold text-red-800">Couldn&rsquo;t load this view</p>
      <p className="mt-1 font-mono text-xs">{String(error?.message || error)}</p>
      <p className="mt-2 text-xs text-red-700/80">Check that the Application API is reachable and the generator&rsquo;s database is populated (Settings → endpoints).</p>
    </div>
  )
}
