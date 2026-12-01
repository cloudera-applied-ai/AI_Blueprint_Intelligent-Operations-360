import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle2, ChevronRight, HeartPulse, ShieldAlert, Users, Wrench } from 'lucide-react'
import { SEVERITY_STYLES } from '../ops/ui'
import IncidentDrawer from './IncidentDrawer'
import { useIncidentAction, useIncidents } from './useIncidents'

/**
 * The incident queue: active incidents worst first, with the SLA clock, status
 * and a one-click acknowledge. A row opens the incident in a drawer with its
 * playbook and timeline. `domain` narrows it to one operating domain.
 */

export const DOMAIN_META = {
  safety: { label: 'Safety', icon: HeartPulse, href: '/safety' },
  security: { label: 'Security', icon: ShieldAlert, href: '/security' },
  maintenance: { label: 'Maintenance', icon: Wrench, href: '/maintenance' },
  guestFlow: { label: 'Guest flow', icon: Users, href: '/guest-flow' },
}

export const STATUS_META = {
  open: { label: 'Open', className: 'border-red-500/40 bg-red-500/10 text-red-700' },
  acknowledged: { label: 'Acknowledged', className: 'border-amber-400/40 bg-amber-400/10 text-amber-800' },
  dispatched: { label: 'Dispatched', className: 'border-blue-500/30 bg-blue-500/10 text-blue-700' },
  resolved: { label: 'Resolved', className: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700' },
}

export function SeverityTag({ severity }) {
  return (
    <span className={`inline-block w-[4.25rem] shrink-0 rounded border px-1 py-0.5 text-center font-mono text-[10px] font-semibold ${SEVERITY_STYLES[severity] || SEVERITY_STYLES.LOW}`}>
      {severity}
    </span>
  )
}

export function StatusTag({ status }) {
  const s = STATUS_META[status] || STATUS_META.open
  return <span className={`inline-block shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${s.className}`}>{s.label}</span>
}

/** Time left on the SLA that applies now (acknowledge, then resolve), ticking. */
export function SlaClock({ incident }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  if (incident.status === 'resolved') {
    return <span className="font-mono text-[11px] text-slate-500">{incident.ageMinutes}m total</span>
  }
  const target = incident.status === 'open' ? incident.sla.ackBy : incident.sla.resolveBy
  const left = Math.round((new Date(target).getTime() - now) / 1000)
  const late = left < 0
  const s = Math.abs(left)
  const text = s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
  return (
    <span className={`font-mono text-[11px] tabular-nums ${late ? 'font-semibold text-red-600' : left < 120 ? 'text-amber-700' : 'text-slate-600'}`}
      title={`${incident.status === 'open' ? 'Acknowledge' : 'Resolve'} by ${new Date(target).toLocaleTimeString()}`}>
      {late ? `+${text} late` : `${text} to ${incident.status === 'open' ? 'ack' : 'resolve'}`}
    </span>
  )
}

export default function IncidentQueue({ domain = null, status = 'active', limit = 50, compact = false, title = 'Incidents', showDomain = true, className = '' }) {
  const { data, error, isLoading } = useIncidents({ status, domain, limit })
  const [openId, setOpenId] = useState(null)
  const ack = useIncidentAction(({ id }) => ({ path: `/api/incidents/${id}/acknowledge` }), { success: (d) => `${d.id} acknowledged` })
  const rows = data?.incidents || []
  const m = domain ? data?.metrics?.domains?.[domain] : data?.metrics?.total
  const selected = rows.find((r) => r.id === openId) || null

  return (
    <section className={`min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <div className="flex items-center gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">{title}</h2>
          {m && (
            <span className="font-mono text-[11px] text-slate-500">
              {m.active} active · {m.unacknowledged} unacknowledged{m.mttaMinutes != null ? ` · MTTA ${m.mttaMinutes}m` : ''}{m.mttrMinutes != null ? ` · MTTR ${m.mttrMinutes}m` : ''}
            </span>
          )}
        </div>
        <Link to={domain ? `/incidents?domain=${domain}` : '/incidents'} className="text-[11px] text-brand-600 hover:text-brand-700 hover:underline">all incidents</Link>
      </header>

      {error && <p className="m-3 rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">Incidents unavailable: {error.message}</p>}
      {isLoading && <p className="p-3 text-xs text-slate-500">Loading incidents…</p>}
      {!isLoading && !error && rows.length === 0 && (
        <p className="flex items-center justify-center gap-2 py-8 text-xs text-slate-500">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" /> No active incidents
        </p>
      )}

      <ul className={`divide-y divide-slate-100 overflow-y-auto scrollbar-thin ${compact ? 'max-h-80' : 'max-h-[36rem]'}`}>
        {rows.map((i) => {
          const D = DOMAIN_META[i.domain]
          return (
            <li key={i.id} className="group flex items-center gap-2 px-3 py-2 hover:bg-slate-50">
              <button type="button" onClick={() => setOpenId(i.id)} className="flex min-w-0 flex-1 items-center gap-2 text-left">
                <SeverityTag severity={i.severity} />
                {showDomain && D && <D.icon className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-label={D.label} />}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-slate-900">
                    <span className="mr-1.5 font-mono text-[11px] font-normal normal-case text-slate-500">{i.id}</span>{i.title}
                    {i.count > 1 && <span className="ml-1.5 rounded bg-slate-100 px-1 font-mono text-[10px] text-slate-600">x{i.count}</span>}
                  </span>
                  <span className="block truncate text-[11px] text-slate-500">
                    {i.area || i.zone || 'Unknown location'}{i.team ? ` · ${i.team}` : ''}{i.owner ? ` · ${i.owner}` : ''}
                  </span>
                </span>
              </button>
              {!compact && <StatusTag status={i.status} />}
              <span className="w-24 shrink-0 text-right"><SlaClock incident={i} /></span>
              {i.status === 'open' ? (
                <button type="button" onClick={() => ack.mutate({ id: i.id })} disabled={ack.isPending}
                  className="shrink-0 rounded border border-slate-300 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:border-brand-500 hover:text-brand-700">
                  Ack
                </button>
              ) : (
                <ChevronRight className="h-4 w-4 shrink-0 text-slate-300 group-hover:text-slate-500" aria-hidden="true" />
              )}
            </li>
          )
        })}
      </ul>

      {selected && <IncidentDrawer incident={selected} onClose={() => setOpenId(null)} />}
    </section>
  )
}
