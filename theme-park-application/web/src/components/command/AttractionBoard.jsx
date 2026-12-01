import { Link } from 'react-router-dom'
import { Ago, Panel, fmt } from '../ops/ui'

/**
 * Attraction board: every attraction, its state and its queue. The state is
 * the generator's own ride status (open, delayed, down, maintenance, closed);
 * from a generator without field operations it is inferred from the last
 * hour's queues and predicted failures in the attraction's area.
 */

export const RIDE_STATE = {
  open: { label: 'Open', dot: 'bg-emerald-500', text: 'text-emerald-700' },
  operating: { label: 'Open', dot: 'bg-emerald-500', text: 'text-emerald-700' },
  delayed: { label: 'Delayed', dot: 'bg-amber-400', text: 'text-amber-800' },
  congested: { label: 'Long queue', dot: 'bg-amber-400', text: 'text-amber-800' },
  'at-risk': { label: 'At risk', dot: 'bg-orange-500', text: 'text-orange-700' },
  down: { label: 'Down', dot: 'bg-red-500', text: 'text-red-700' },
  maintenance: { label: 'Maintenance', dot: 'bg-blue-500', text: 'text-blue-700' },
  closed: { label: 'Closed', dot: 'bg-slate-400', text: 'text-slate-600' },
}

const ORDER = { down: 0, maintenance: 1, 'at-risk': 2, delayed: 3, congested: 4, closed: 5, open: 6, operating: 6 }

export default function AttractionBoard({ attractions = [], className = '', limit = 20 }) {
  const rows = [...attractions].sort((a, b) => (ORDER[a.status] ?? 9) - (ORDER[b.status] ?? 9) || a.attraction.localeCompare(b.attraction))
  const counts = rows.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] || 0) + 1 }), {})
  return (
    <Panel title="Attractions" className={className} bodyClassName=""
      right={<Link to="/maintenance" className="text-[11px] text-brand-600 hover:text-brand-700 hover:underline">maintenance</Link>}>
      <p className="border-b border-slate-100 px-3 py-1.5 font-mono text-[11px] text-slate-600">
        {Object.entries(counts).map(([k, n]) => `${n} ${(RIDE_STATE[k] || RIDE_STATE.open).label.toLowerCase()}`).join(' · ') || 'no rides reported in the last hour'}
      </p>
      <ul className="max-h-80 divide-y divide-slate-100 overflow-y-auto scrollbar-thin">
        {rows.slice(0, limit).map((r) => {
          const s = RIDE_STATE[r.status] || RIDE_STATE.open
          return (
            <li key={r.attraction} className="flex items-center gap-2 px-3 py-1.5 text-xs" title={r.reason || undefined}>
              <span className={`h-2 w-2 shrink-0 rounded-full ${s.dot}`} />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium text-slate-900">{r.attraction}</span>
                <span className="block truncate text-[11px] text-slate-500">
                  {r.area}{r.reason ? ` · ${r.reason}` : ''}{r.status !== 'open' && r.since ? ' · ' : ''}
                  {r.status !== 'open' && r.since && <Ago at={r.since} />}
                </span>
              </span>
              <span className={`shrink-0 text-[11px] font-semibold ${s.text}`}>{s.label}</span>
              <span className="w-14 shrink-0 text-right font-mono tabular-nums text-slate-700">{r.avgWaitMinutes != null ? `${fmt.dec(r.avgWaitMinutes)}m` : '-'}</span>
            </li>
          )
        })}
      </ul>
    </Panel>
  )
}
