import { Bell, Gavel, SlidersHorizontal, OctagonX, Zap, ChevronRight, Activity } from 'lucide-react'
import { Panel, Ago, SEVERITY_STYLES } from '../ops/ui'
import { ApprovalStatusBadge, DecisionBadge, RiskBadge, ErrorLine, ModeBadge, dateTime } from './ui'
import { useEvents } from './useHarness'

const TYPES = [
  { value: '', label: 'All events' },
  { value: 'proposal', label: 'Proposals' },
  { value: 'approval_decision', label: 'Approval decisions' },
  { value: 'notification', label: 'Notifications' },
  { value: 'agent_config', label: 'Agent config' },
  { value: 'harness_pause', label: 'Kill switch' },
]

const TYPE_META = {
  proposal: { icon: Zap, cls: 'text-brand-600' },
  approval_decision: { icon: Gavel, cls: 'text-amber-700' },
  notification: { icon: Bell, cls: 'text-sky-700' },
  agent_config: { icon: SlidersHorizontal, cls: 'text-slate-700' },
  harness_pause: { icon: OctagonX, cls: 'text-red-600' },
}

/** The harness audit trail, newest first, filtered server-side. */
export default function AuditFeed({ filter, setFilter, specialists, agentsById, onOpenRun }) {
  const events = useEvents({ type: filter.type, agentId: filter.agentId, limit: 100 })
  const rows = events.data || []

  return (
    <Panel
      title={`Audit trail · ${rows.length}`}
      bodyClassName=""
      right={(
        <div className="flex items-center gap-1.5">
          <select aria-label="Event type" value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}
            className="rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-800 focus:border-brand-500 focus:outline-none">
            {TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
          </select>
          <select aria-label="Agent" value={filter.agentId} onChange={(e) => setFilter({ ...filter, agentId: e.target.value })}
            className="rounded border border-slate-300 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-800 focus:border-brand-500 focus:outline-none">
            <option value="">All agents</option>
            {specialists.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </div>
      )}
    >
      {events.error && !events.data && <ErrorLine error={events.error} />}
      {rows.length === 0 && !events.error && (
        <div className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-slate-500">
          <Activity className="h-4 w-4" aria-hidden="true" />
          {events.isLoading ? 'Loading…' : 'No events match.'}
        </div>
      )}
      {rows.length > 0 && (
        <ul className="max-h-[520px] divide-y divide-slate-200/70 overflow-y-auto">
          {rows.map((ev) => {
            const meta = TYPE_META[ev.type] || TYPE_META.agent_config
            const Icon = meta.icon
            const clickable = Boolean(ev.runId)
            const Row = clickable ? 'button' : 'div'
            return (
              <li key={ev.id}>
                <Row
                  {...(clickable ? { type: 'button', onClick: () => onOpenRun(ev.runId) } : {})}
                  className={`flex w-full items-start gap-2.5 px-3 py-1.5 text-left ${clickable ? 'group hover:bg-slate-200/50' : ''}`}
                >
                  <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${meta.cls}`} aria-hidden="true" />
                  <span className="w-14 shrink-0 font-mono text-[10px] text-slate-500 sm:w-20" title={dateTime(ev.at)}>
                    <Ago at={ev.at} />
                  </span>
                  <span className="hidden w-32 shrink-0 truncate text-[11px] text-slate-600 md:block">
                    {ev.agentId ? (agentsById[ev.agentId]?.name || ev.agentId) : 'harness'}
                  </span>
                  <span className="min-w-0 flex-1 text-[11px] text-slate-700"><EventBody ev={ev} agentsById={agentsById} /></span>
                  {clickable && <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400 group-hover:text-brand-600" aria-hidden="true" />}
                </Row>
              </li>
            )
          })}
        </ul>
      )}
    </Panel>
  )
}

function EventBody({ ev, agentsById }) {
  const agent = <span className="text-slate-600 md:hidden">{ev.agentId ? `${agentsById[ev.agentId]?.name || ev.agentId}: ` : ''}</span>
  switch (ev.type) {
    case 'proposal':
      return (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {agent}
          <span className="font-mono font-semibold text-slate-900">{ev.action}</span>
          {ev.target && ev.target !== '*' && <span className="text-slate-500">@ {ev.target}</span>}
          <RiskBadge risk={ev.risk} />
          <DecisionBadge decision={ev.decision} />
          <span className="text-slate-500">{ev.reason}</span>
          {ev.outcome && <span className="font-mono text-[10px] text-slate-600">outcome {ev.outcome}</span>}
        </span>
      )
    case 'approval_decision':
      return (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {agent}
          <span className="font-mono font-semibold text-slate-900">{ev.action}</span>
          <ApprovalStatusBadge status={ev.decision} />
          <span className="text-slate-600">by {ev.by}</span>
          {ev.note && <span className="text-slate-500">· {ev.note}</span>}
        </span>
      )
    case 'notification':
      return (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {agent}
          <span className={`rounded border px-1 font-mono text-[9px] font-semibold ${SEVERITY_STYLES[ev.severity] || SEVERITY_STYLES.LOW}`}>{ev.severity}</span>
          <span>{ev.message}</span>
          <span className="font-mono text-[10px] text-slate-500">{ev.delivered ? 'delivered' : 'recorded'}</span>
        </span>
      )
    case 'agent_config':
      return (
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
          {agent}
          <span>{ev.enabled ? 'enabled' : 'disabled'}</span>
          <ModeBadge mode={ev.mode} />
          <span className="text-slate-600">by {ev.by}</span>
        </span>
      )
    case 'harness_pause':
      return (
        <span className={ev.paused ? 'font-semibold text-red-700' : 'text-emerald-700'}>
          Kill switch {ev.paused ? 'engaged' : 'released'} <span className="font-normal text-slate-600">by {ev.by}</span>
        </span>
      )
    default:
      return <span className="font-mono text-[10px] text-slate-600">{ev.type}</span>
  }
}
