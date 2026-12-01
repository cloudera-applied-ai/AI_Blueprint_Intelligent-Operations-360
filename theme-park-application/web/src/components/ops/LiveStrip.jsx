import { useQuery } from '@tanstack/react-query'
import { Users, CloudSun, SlidersHorizontal, Radio, Loader2 } from 'lucide-react'
import { apiFetch } from '../../services/api'
import { fmt } from '../park360/ui'
import { StatusDot, Ago } from './ui'

/**
 * The live status strip: park open, guests, weather and active agent controls,
 * from the generator's /api/live/state. An unreachable generator is a state to
 * show, not an error, and the analytics below keep working.
 */
export default function LiveStrip({ settings }) {
  const { data: live, isLoading, dataUpdatedAt } = useQuery({
    queryKey: ['live-state'],
    // Non-throwing fetch: an unreachable generator is a state to show, not an error.
    queryFn: ({ signal }) => apiFetch(settings, '/api/live/state', { signal, timeoutMs: 8000 }),
    refetchInterval: 30000,
    staleTime: 15000,
    enabled: !!settings?.dataGenerator?.endpoint,
  })

  if (!settings?.dataGenerator?.endpoint) {
    return <StripShell><StatusDot status="off" /><span className="text-slate-600">Live feed not configured. Set the Data Generator endpoint in Settings.</span></StripShell>
  }
  if (isLoading) {
    return <StripShell><Loader2 className="h-3.5 w-3.5 animate-spin text-slate-600" aria-label="Loading live state" /><span className="text-slate-500">Connecting to live feed…</span></StripShell>
  }
  if (!live?.ok) {
    return (
      <StripShell tone="warn">
        <span className="inline-flex items-center gap-1.5 font-semibold text-amber-700"><StatusDot status="warn" />Live feed unavailable</span>
        <span className="truncate text-slate-600">Historical views below still work. {live?.error}</span>
      </StripShell>
    )
  }

  const s = live.data
  const controls = s.operationalControls || []
  return (
    <StripShell>
      <Cell>
        <StatusDot status={s.isOpen ? 'ok' : 'off'} />
        <span className={`font-semibold ${s.isOpen ? 'text-emerald-600' : 'text-slate-700'}`}>{s.isOpen ? 'Park open' : 'Park closed'}</span>
      </Cell>
      <Cell icon={Users} label="Guests in park"><span className="font-mono tabular-nums text-slate-950">{fmt.num(s.activeVisitors)}</span></Cell>
      {s.weather && (
        <Cell icon={CloudSun} label="Weather">
          <span className="capitalize text-slate-900">{s.weather.condition}</span>
          {s.weather.temperature != null && <span className="font-mono tabular-nums text-slate-950">{s.weather.temperature}°F</span>}
        </Cell>
      )}
      <Cell icon={SlidersHorizontal} label="Agent controls" title={controls.map((c) => `${c.controlType} @ ${c.scopeKey}`).join('\n') || 'No active controls'}>
        <span className={`font-mono tabular-nums ${controls.length ? 'text-brand-600' : 'text-slate-950'}`}>{controls.length}</span>
        <span className="text-slate-500">active</span>
      </Cell>
      <span className="ml-auto inline-flex items-center gap-1.5 font-mono text-[11px] text-slate-500">
        <Radio className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
        live · {s.timestamp ? `as of ${fmt.time(s.timestamp)}` : <>updated <Ago at={dataUpdatedAt} /></>}
      </span>
    </StripShell>
  )
}

function Cell({ icon: Icon = null, label = null, title, children }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={title}>
      {Icon && <Icon className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />}
      {label && <span className="text-[11px] uppercase tracking-wider text-slate-500">{label}</span>}
      {children}
    </span>
  )
}

function StripShell({ children, tone = null }) {
  return (
    <div className={`flex flex-wrap items-center gap-x-5 gap-y-1.5 rounded-lg border bg-white shadow-sm px-3 py-2 text-xs ${tone === 'warn' ? 'border-amber-400/40' : 'border-slate-200'}`}>
      {children}
    </div>
  )
}

