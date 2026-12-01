import { useQuery } from '@tanstack/react-query'
import { useSettings } from '../../contexts/SettingsContext'
import { apiGet } from '../../services/api'
import { Ago, Panel } from '../ops/ui'

/**
 * Field teams: who is on shift, who is out on a job, and the jobs in hand,
 * from the generator's field operations (/api/live/field, proxied with the
 * app token).
 */

const STATUS = {
  requested: { label: 'Requested', className: 'text-slate-600' },
  dispatched: { label: 'En route', className: 'text-blue-700' },
  on_scene: { label: 'On scene', className: 'text-amber-800' },
  resolved: { label: 'Done', className: 'text-emerald-700' },
}

export default function FieldTeamsCard({ className = '' }) {
  const { settings } = useSettings()
  const { data, error } = useQuery({
    queryKey: ['field'],
    queryFn: ({ signal }) => apiGet(settings, '/api/live/field', { signal, timeoutMs: 10000 }),
    refetchInterval: 15000,
    staleTime: 10000,
    enabled: Boolean(settings?.dataGenerator?.endpoint),
  })

  const teams = {}
  for (const s of data?.staff || []) {
    const t = teams[s.team] || (teams[s.team] = { team: s.team, onShift: 0, busy: 0 })
    if (s.onShift) t.onShift += 1
    if (s.busy) t.busy += 1
  }
  const active = (data?.responses || []).filter((r) => r.status !== 'resolved')

  return (
    <Panel title="Field teams" className={className} bodyClassName="">
      {error && <p className="m-3 text-xs text-slate-500">Field operations unavailable: {error.message}</p>}
      {data && (
        <>
          <ul className="grid grid-cols-2 gap-x-3 gap-y-1 border-b border-slate-100 px-3 py-2 text-xs">
            {Object.values(teams).map((t) => (
              <li key={t.team} className="flex items-center justify-between gap-2">
                <span className="truncate text-slate-700">{t.team}</span>
                <span className="font-mono tabular-nums text-slate-900" title={`${t.busy} on a job, ${t.onShift} on shift`}>
                  <span className={t.busy ? 'text-brand-700' : 'text-slate-400'}>{t.busy}</span>/{t.onShift}
                </span>
              </li>
            ))}
          </ul>
          <p className="px-3 pt-2 text-[10px] uppercase tracking-wider text-slate-500">On a job · {active.length}</p>
          <ul className="max-h-60 divide-y divide-slate-100 overflow-y-auto scrollbar-thin">
            {active.length === 0 && <li className="px-3 py-3 text-xs text-slate-500">Nobody is out on a job.</li>}
            {active.map((r) => {
              const s = STATUS[r.status] || STATUS.requested
              return (
                <li key={r.id} className="flex items-center gap-2 px-3 py-1.5 text-xs">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium text-slate-900">{r.staffName || r.team}</span>
                    <span className="block truncate text-[11px] text-slate-500">{r.team} · {r.area || r.zone || 'back of house'}</span>
                  </span>
                  <span className={`shrink-0 text-[11px] font-semibold ${s.className}`}>{s.label}</span>
                  <span className="w-12 shrink-0 text-right font-mono text-[11px] text-slate-500"><Ago at={r.requestedAt} suffix="" /></span>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </Panel>
  )
}
