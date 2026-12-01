import { Link } from 'react-router-dom'
import { ArrowRight, HeartPulse, RefreshCw, ShieldAlert, Users, Wrench } from 'lucide-react'
import { useSettings } from '../contexts/SettingsContext'
import { useCommandCenter } from '../components/domain/DomainShell'
import LiveStrip from '../components/ops/LiveStrip'
import { Ago, Panel, Sparkline, StatusDot, StatusPill, STATUS_STYLES, fmt } from '../components/ops/ui'
import ZoneMap from '../components/command/ZoneMap'
import HandoverCard from '../components/command/HandoverCard'
import AttractionBoard from '../components/command/AttractionBoard'
import FieldTeamsCard from '../components/command/FieldTeamsCard'
import IncidentQueue from '../components/incidents/IncidentQueue'
import { PlatformCard } from '../components/platform/ClouderaConnectors'

/**
 * Command Center: the park on one screen. A light per operating domain, the
 * zone map, the incident queue, the attraction board and the shift handover.
 * Everything else is a click away on the domain pages.
 */

const ICONS = { safety: HeartPulse, security: ShieldAlert, maintenance: Wrench, guestFlow: Users }
const SPARK = { safety: '#ef4444', security: '#2563eb', maintenance: '#f59e0b', guestFlow: '#ff540c' }

export default function CommandCenter() {
  const { settings } = useSettings()
  const { data, error, isLoading, isFetching, refetch, dataUpdatedAt } = useCommandCenter({ refetchInterval: 15000 })

  return (
    <div className="space-y-3 text-slate-800">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight text-slate-950">Command Center</h1>
          {data && <StatusPill status={data.overall} />}
        </div>
        <div className="flex items-center gap-3 font-mono text-[11px] text-slate-600">
          {data && <span>updated <Ago at={dataUpdatedAt ? new Date(dataUpdatedAt).toISOString() : null} /></span>}
          <button type="button" onClick={() => refetch()} className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200" aria-label="Refresh now">
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <LiveStrip settings={settings} />

      {error && !data && (
        <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-700">Command Center unavailable: {error.message}</p>
      )}
      {isLoading && <p className="py-16 text-center font-mono text-sm text-slate-500">Loading the park…</p>}

      {data && (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {['safety', 'security', 'maintenance', 'guestFlow'].map((k) => <DomainTile key={k} d={data.domains[k]} />)}
          </div>

          <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
            <div className="space-y-3 xl:col-span-2">
              <Panel title="Park map · last hour">
                <ZoneMap zones={data.zones} />
              </Panel>
              <IncidentQueue title="Incident queue" limit={40} />
            </div>
            <div className="space-y-3">
              <HandoverCard />
              <AttractionBoard attractions={data.attractions} />
              <FieldTeamsCard />
              <PlatformCard />
            </div>
          </div>
        </>
      )}
    </div>
  )
}

function DomainTile({ d }) {
  const Icon = ICONS[d.key]
  const s = STATUS_STYLES[d.status] || STATUS_STYLES.off
  return (
    <Link to={d.link} className={`group block min-w-0 rounded-lg border bg-white p-3 shadow-sm transition-colors hover:bg-slate-50 ${s.ring}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2">
          <Icon className="h-4 w-4 text-slate-500" aria-hidden="true" />
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-700">{d.label}</span>
        </span>
        <span className={`inline-flex items-center gap-1.5 font-mono text-[11px] font-semibold ${s.text}`}>
          <StatusDot status={d.status} pulse />{s.label}
        </span>
      </div>
      <div className="mt-2 flex items-baseline justify-between gap-2">
        <p className="font-mono text-3xl font-semibold tabular-nums text-slate-950">{fmt.num(d.headline.value)}</p>
        <p className="text-right text-[11px] text-slate-500">{d.headline.label}</p>
      </div>
      <p className="mt-1 line-clamp-2 min-h-[2rem] text-xs text-slate-600" title={d.reason}>{d.reason}</p>
      <dl className="mt-2 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2">
        {d.metrics.map((m) => (
          <div key={m.label} className="min-w-0">
            <dt className="truncate text-[10px] uppercase tracking-wider text-slate-500" title={m.label}>{m.label}</dt>
            <dd className="truncate font-mono text-xs font-semibold text-slate-900">{typeof m.value === 'number' ? fmt.num(m.value) : m.value}</dd>
          </div>
        ))}
      </dl>
      {d.spark && <div className="mt-2"><Sparkline points={d.spark} color={SPARK[d.key]} height={24} /></div>}
      <p className="mt-1 flex items-center gap-1 text-[11px] text-brand-600 opacity-0 transition-opacity group-hover:opacity-100">
        Open {d.label.toLowerCase()} <ArrowRight className="h-3 w-3" aria-hidden="true" />
      </p>
    </Link>
  )
}
