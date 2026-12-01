import { useSearchParams } from 'react-router-dom'
import { Siren } from 'lucide-react'
import IncidentQueue, { DOMAIN_META } from '../components/incidents/IncidentQueue'
import { useIncidents } from '../components/incidents/useIncidents'
import { Kpi } from '../components/park360/ui'

/**
 * Incidents: every incident across the domains, with response times. Filter by
 * domain and status; a row opens the incident with its playbook.
 */

const STATUSES = [
  { key: 'active', label: 'Active' },
  { key: 'open', label: 'Unacknowledged' },
  { key: 'dispatched', label: 'Dispatched' },
  { key: 'resolved', label: 'Resolved' },
  { key: 'all', label: 'All' },
]

export default function Incidents() {
  const [params, setParams] = useSearchParams()
  const domain = DOMAIN_META[params.get('domain')] ? params.get('domain') : ''
  const status = STATUSES.some((s) => s.key === params.get('status')) ? params.get('status') : 'active'
  const { data } = useIncidents({ status: 'active', limit: 1 })
  const metrics = data?.metrics
  const m = domain ? metrics?.domains?.[domain] : metrics?.total

  const set = (key, value) => {
    const next = new URLSearchParams(params)
    if (value) next.set(key, value); else next.delete(key)
    setParams(next, { replace: true })
  }

  return (
    <div className="space-y-3 text-slate-800">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10">
            <Siren className="h-5 w-5 text-brand-600" aria-hidden="true" />
          </span>
          <div>
            <h1 className="text-lg font-semibold tracking-tight text-slate-950">Incidents</h1>
            <p className="text-xs text-slate-600">Opened from safety and security events, sensor alarms and predicted failures; worked through their playbooks.</p>
          </div>
        </div>
      </header>

      <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
        <Kpi label="Active" value={m ? m.active : '-'} tone={m?.activeBySeverity?.CRITICAL ? 'bad' : m?.active ? 'warn' : 'good'}
          hint={m ? `${m.activeBySeverity.CRITICAL} critical, ${m.activeBySeverity.HIGH} high` : null} />
        <Kpi label="Unacknowledged" value={m ? m.unacknowledged : '-'} tone={m?.unacknowledged ? 'warn' : 'neutral'} />
        <Kpi label="Opened, 24h" value={m ? m.opened : '-'} />
        <Kpi label="Resolved, 24h" value={m ? m.resolved : '-'} />
        <Kpi label="Time to acknowledge" value={m?.mttaMinutes != null ? `${m.mttaMinutes}m` : '-'} hint="Average, last 24h" />
        <Kpi label="Time to resolve" value={m?.mttrMinutes != null ? `${m.mttrMinutes}m` : '-'}
          hint={m ? `${m.ackBreaches + m.resolveBreaches} SLA breaches in 24h` : null}
          tone={m && m.ackBreaches + m.resolveBreaches > 0 ? 'warn' : 'neutral'} />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex overflow-hidden rounded-md border border-slate-300 text-xs" role="group" aria-label="Domain">
          {[['', 'All domains'], ...Object.entries(DOMAIN_META).map(([k, v]) => [k, v.label])].map(([k, l]) => (
            <button key={k || 'all'} type="button" onClick={() => set('domain', k)} aria-pressed={domain === k}
              className={`px-2.5 py-1 ${domain === k ? 'bg-brand-500 font-semibold text-white' : 'text-slate-700 hover:bg-slate-100'}`}>{l}</button>
          ))}
        </div>
        <div className="flex overflow-hidden rounded-md border border-slate-300 text-xs" role="group" aria-label="Status">
          {STATUSES.map((s) => (
            <button key={s.key} type="button" onClick={() => set('status', s.key)} aria-pressed={status === s.key}
              className={`px-2.5 py-1 ${status === s.key ? 'bg-slate-800 font-semibold text-white' : 'text-slate-700 hover:bg-slate-100'}`}>{s.label}</button>
          ))}
        </div>
      </div>

      <IncidentQueue domain={domain || null} status={status === 'all' ? null : status} limit={300} title={`${STATUSES.find((s) => s.key === status)?.label || 'All'} incidents`} />
    </div>
  )
}
