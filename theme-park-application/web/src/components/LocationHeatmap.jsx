import { useMemo } from 'react'
import { Loader2, MapPin } from 'lucide-react'
import { fmt } from './ops/ui'

/** Share of the park in one area at which it is flagged as a crowding hot spot. */
const HOT_SHARE = 30
const WARM_SHARE = 20

// `data` is area population from the generator: either the `{ area: count }`
// map in /api/live/state, or the `[{ area, count }]` list in /api/live/visitors.
//
// Rendered as a ranked bar list rather than a chart: area names stay readable
// at any width and the busiest areas, the ones that need attention, come first.
export default function LocationHeatmap({ data, loading = false }) {
  const rows = useMemo(() => {
    if (!data || typeof data !== 'object') return []
    const population = Array.isArray(data)
      ? Object.fromEntries(data.map(({ area, count }) => [area, count]))
      : data
    const total = Object.values(population).reduce((sum, n) => sum + (Number(n) || 0), 0)
    return Object.entries(population)
      .map(([area, count]) => ({
        area: area.includes(' ') ? area : area.replace(/([A-Z])/g, ' $1').trim(),
        visitors: Number(count) || 0,
        share: total > 0 ? ((Number(count) || 0) / total) * 100 : 0,
      }))
      .sort((a, b) => b.visitors - a.visitors)
  }, [data])

  const total = rows.reduce((sum, r) => sum + r.visitors, 0)
  const max = Math.max(...rows.map((r) => r.visitors), 1)

  if (loading) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 font-mono text-xs text-slate-600">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading area population…
      </div>
    )
  }

  if (!rows.length) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-1 text-xs text-slate-600">
        <MapPin className="h-5 w-5 text-slate-400" aria-hidden="true" />
        No area population yet. Waiting for the live feed.
      </div>
    )
  }

  if (total === 0) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-1 text-xs text-slate-600">
        <MapPin className="h-5 w-5 text-slate-400" aria-hidden="true" />
        No visitors in any area · {rows.length} areas monitored
      </div>
    )
  }

  return (
    <div>
      <div className="flex items-center justify-between border-b border-slate-200 px-3 py-1.5 font-mono text-[11px] text-slate-600">
        <span><span className="text-slate-900">{fmt.num(total)}</span> in park · {rows.length} areas</span>
        <span>least busy <span className="text-slate-800">{rows[rows.length - 1].area}</span></span>
      </div>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
            <th className="px-3 py-1.5 font-medium">Area</th>
            <th className="w-full px-3 py-1.5 font-medium"><span className="sr-only">Share</span></th>
            <th className="px-3 py-1.5 text-right font-medium">Guests</th>
            <th className="px-3 py-1.5 text-right font-medium">Share</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {rows.map((r) => {
            const hot = r.share >= HOT_SHARE
            const warm = r.share >= WARM_SHARE
            return (
              <tr key={r.area}>
                <td className="whitespace-nowrap px-3 py-1.5 text-slate-800">{r.area}</td>
                <td className="px-3 py-1.5">
                  <div className="h-1.5 min-w-[3rem] rounded bg-slate-200">
                    <div
                      className={`h-1.5 rounded ${hot ? 'bg-red-500' : warm ? 'bg-amber-400' : 'bg-brand-500'}`}
                      style={{ width: `${(r.visitors / max) * 100}%` }}
                    />
                  </div>
                </td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-900">{fmt.num(r.visitors)}</td>
                <td className={`px-3 py-1.5 text-right font-mono tabular-nums ${hot ? 'text-red-600' : warm ? 'text-amber-700' : 'text-slate-600'}`}>
                  {fmt.dec(r.share)}%
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
