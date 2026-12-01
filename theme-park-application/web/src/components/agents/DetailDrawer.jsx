import { useEffect } from 'react'
import {
  X, ArrowLeft, Search, Wrench, Brain, MessageSquare, AlertTriangle, Gauge, Bell, ChevronRight, CircleDot,
} from 'lucide-react'
import { StatusDot, StatusPill, SEVERITY_STYLES } from '../ops/ui'
import {
  AgentIcon, ActionParams, DecisionBadge, ModeBadge, RiskBadge, Tag, Empty, ErrorLine, ms, dateTime, targetLabel,
} from './ui'
import { Totals, BriefingText } from './CyclesPanel'
import { useCycleDetail, useRunDetail } from './useHarness'

/**
 * Right-hand drawer for a cycle or a specialist run. `stack` is a small
 * navigation history ([{ kind, id }]) so opening a run from a cycle can go
 * back to the cycle.
 */
export default function DetailDrawer({ stack, onPush, onBack, onClose, agentsById }) {
  const top = stack[stack.length - 1]
  useEffect(() => {
    if (!top) return undefined
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [top, onClose])
  if (!top) return null

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={top.kind === 'run' ? 'Run detail' : 'Cycle detail'}>
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-2xl flex-col border-l border-slate-200 bg-white text-slate-800 shadow-2xl">
        <header className="flex items-center gap-2 border-b border-slate-200 bg-white px-3 py-2">
          {stack.length > 1 && (
            <button type="button" onClick={onBack} className="rounded p-1 text-slate-600 hover:bg-slate-200 hover:text-slate-900" aria-label="Back">
              <ArrowLeft className="h-4 w-4" />
            </button>
          )}
          <h2 className="flex-1 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
            {top.kind === 'run' ? 'Specialist run' : 'Orchestration cycle'}
            <span className="ml-2 font-mono normal-case tracking-normal text-slate-400">{top.id}</span>
          </h2>
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-600 hover:bg-slate-200 hover:text-slate-900" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </header>
        <div className="flex-1 overflow-y-auto">
          {top.kind === 'run'
            ? <RunDetail id={top.id} agentsById={agentsById} />
            : <CycleDetail id={top.id} onOpenRun={(id) => onPush({ kind: 'run', id })} agentsById={agentsById} />}
        </div>
      </aside>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Cycle
// ---------------------------------------------------------------------------

function CycleDetail({ id, onOpenRun, agentsById }) {
  const { data: c, error, isLoading } = useCycleDetail(id)
  if (isLoading) return <Empty>Loading cycle…</Empty>
  if (error) return <ErrorLine error={error} />
  if (!c) return null
  const runsByAgent = new Map((c.runs || []).map((r) => [r.agentId, r]))

  return (
    <div className="space-y-4 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <StatusDot status={c.status === 'error' ? 'crit' : c.status === 'running' ? 'warn' : 'ok'} />
        <span className="text-sm font-semibold text-slate-950">{dateTime(c.startedAt)}</span>
        <Tag>{c.trigger}</Tag>
        <Tag>{c.engine}</Tag>
        {c.paused && <Tag className="border-red-500/50 text-red-700">paused</Tag>}
        <span className="ml-auto font-mono text-[11px] text-slate-500">by {c.by} · {ms(c.tookMs)}</span>
      </div>
      {c.error && <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">{c.error}</p>}

      <Block title="Briefing" right={c.briefing?.by && <span className="font-mono text-[10px] text-slate-500">{c.briefing.by}</span>}>
        <BriefingText cycle={c} />
        <div className="mt-2"><Totals totals={c.totals} /></div>
      </Block>

      {c.situation && (
        <Block title="Situation at dispatch" right={<StatusPill status={c.situation.overall} />}>
          <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
            {(c.situation.lights || []).filter((l) => l.status === 'warn' || l.status === 'crit').map((l) => (
              <li key={l.key} className="flex items-start gap-1.5 text-[11px]">
                <span className="mt-1"><StatusDot status={l.status} /></span>
                <span><span className="font-medium text-slate-800">{l.label}</span> <span className="text-slate-600">{l.reason}</span></span>
              </li>
            ))}
          </ul>
          <p className="mt-1.5 font-mono text-[10px] text-slate-500">{c.situation.alerts} open exception(s)</p>
        </Block>
      )}

      <Block title={`Dispatched · ${c.dispatched?.length || 0}`}>
        {!c.dispatched?.length && <p className="text-xs text-slate-500">Nothing needed dispatching.</p>}
        <ul className="space-y-1.5">
          {(c.dispatched || []).map((d) => {
            const r = runsByAgent.get(d.agentId)
            return (
              <li key={d.agentId}>
                <button type="button" disabled={!r} onClick={() => r && onOpenRun(r.id)}
                  className="group flex w-full items-start gap-2.5 rounded-md border border-slate-200 bg-slate-100/60 p-2 text-left hover:border-slate-300 hover:bg-slate-200/60 disabled:cursor-default">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded bg-brand-500/15 text-brand-600">
                    <AgentIcon icon={agentsById[d.agentId]?.icon} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">{d.name}</span>
                      {r && <span className="flex items-center gap-1.5 font-mono text-[10px] text-slate-500">
                        {r.status} · {r.proposals?.length || 0} proposal(s)
                        <ChevronRight className="h-3.5 w-3.5 group-hover:text-brand-600" aria-hidden="true" />
                      </span>}
                    </span>
                    <span className="block text-[11px] text-slate-600">{d.reasons.join('; ')}</span>
                    {r?.summary && <span className="mt-1 block text-[11px] text-slate-700">{r.summary}</span>}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </Block>

      {c.skipped?.length > 0 && (
        <Block title={`Skipped · ${c.skipped.length}`}>
          <ul className="space-y-0.5 text-[11px]">
            {c.skipped.map((s) => (
              <li key={s.agentId} className="text-slate-600">
                <span className="text-slate-800">{agentsById[s.agentId]?.name || s.agentId}</span> · {s.reason}
              </li>
            ))}
          </ul>
        </Block>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

const STEP = {
  detector: { icon: Search, cls: 'text-sky-700 bg-sky-500/10 border-sky-500/30', label: 'detector' },
  tool: { icon: Wrench, cls: 'text-brand-700 bg-brand-500/10 border-brand-500/30', label: 'tool' },
  thought: { icon: Brain, cls: 'text-blue-700 bg-blue-500/10 border-blue-500/30', label: 'thought' },
  answer: { icon: MessageSquare, cls: 'text-emerald-700 bg-emerald-500/10 border-emerald-500/30', label: 'answer' },
  fallback: { icon: AlertTriangle, cls: 'text-amber-700 bg-amber-400/10 border-amber-400/30', label: 'fallback' },
  budget: { icon: Gauge, cls: 'text-red-700 bg-red-500/10 border-red-500/30', label: 'budget' },
}

function RunDetail({ id, agentsById }) {
  const { data: r, error, isLoading } = useRunDetail(id)
  if (isLoading) return <Empty>Loading run…</Empty>
  if (error) return <ErrorLine error={error} />
  if (!r) return null
  const t0 = new Date(r.startedAt).getTime()

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-brand-500/15 text-brand-600">
          <AgentIcon icon={agentsById[r.agentId]?.icon} className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-slate-950">{r.agentName}</h3>
            <StatusDot status={r.status === 'error' ? 'crit' : r.status === 'running' ? 'warn' : 'ok'} />
            <span className="font-mono text-[11px] text-slate-600">{r.status}</span>
            {r.severity && <span className={`rounded border px-1.5 py-px font-mono text-[10px] font-semibold ${SEVERITY_STYLES[r.severity] || SEVERITY_STYLES.LOW}`}>{r.severity}</span>}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            <Tag>{r.engine}</Tag>
            <ModeBadge mode={r.mode} />
            <Tag>{r.trigger}</Tag>
            <span className="font-mono text-[10px] text-slate-500">{dateTime(r.startedAt)} · {ms(r.tookMs)}</span>
            {(r.tokens?.in || r.tokens?.out) ? (
              <span className="font-mono text-[10px] text-slate-500">· tokens {r.tokens.in} in / {r.tokens.out} out</span>
            ) : null}
          </div>
        </div>
      </div>

      {r.error && <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">{r.error}</p>}

      <Block title="Why it was dispatched">
        <ul className="space-y-0.5">
          {(r.reasons || []).map((x) => (
            <li key={x} className="flex items-start gap-1.5 text-xs text-slate-700">
              <CircleDot className="mt-0.5 h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" /> {x}
            </li>
          ))}
        </ul>
      </Block>

      {r.summary && (
        <Block title="Assessment">
          <p className="whitespace-pre-line text-[13px] leading-relaxed text-slate-800">{r.summary}</p>
        </Block>
      )}

      <Block title={`Steps · ${r.steps?.length || 0}`}>
        {!r.steps?.length && <p className="text-xs text-slate-500">No steps recorded.</p>}
        <ol className="relative space-y-2 before:absolute before:bottom-2 before:left-[11px] before:top-2 before:w-px before:bg-slate-200">
          {(r.steps || []).map((s, i) => {
            const st = STEP[s.type] || STEP.tool
            const Icon = st.icon
            const offset = s.at ? new Date(s.at).getTime() - t0 : null
            return (
              <li key={i} className="relative flex gap-2.5">
                <span className={`relative z-10 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border ${st.cls}`}>
                  <Icon className="h-3 w-3" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1 rounded border border-slate-200 bg-slate-100/60 px-2 py-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="font-mono text-[10px] uppercase tracking-wide text-slate-500">{st.label}</span>
                      {(s.tool || s.detector) && <span className="truncate font-mono text-[11px] font-semibold text-slate-900">{s.tool || s.detector}</span>}
                    </span>
                    {offset != null && <span className="shrink-0 font-mono text-[10px] text-slate-400">+{ms(offset)}</span>}
                  </div>
                  {s.args && Object.keys(s.args).length > 0 && (
                    <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded bg-slate-50/70 px-1.5 py-1 font-mono text-[10px] text-slate-600">{JSON.stringify(s.args)}</pre>
                  )}
                  {s.result && <p className={`mt-1 text-[11px] ${s.result === 'nothing to do' ? 'text-slate-500' : 'text-slate-700'}`}>{s.result}</p>}
                  {s.detail && <p className="mt-1 whitespace-pre-line text-[11px] text-slate-700">{s.detail}</p>}
                  {s.error && <p className="mt-1 text-[11px] text-red-700">error: {s.error}</p>}
                </div>
              </li>
            )
          })}
        </ol>
      </Block>

      <Block title={`Proposals · ${r.proposals?.length || 0}`}>
        {!r.proposals?.length && <p className="text-xs text-slate-500">No action proposed.</p>}
        <ul className="space-y-2">
          {(r.proposals || []).map((p) => (
            <li key={p.id} className="space-y-1.5 rounded-md border border-slate-200 bg-slate-100/60 p-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-xs font-semibold text-slate-950">{p.action?.type}</span>
                <span className="text-[11px] text-slate-500">@ {targetLabel(p.target)}</span>
                <span className="ml-auto flex gap-1"><RiskBadge risk={p.risk} /><DecisionBadge decision={p.decision} /></span>
              </div>
              <ActionParams action={p.action} />
              {p.rationale && <p className="text-[11px] text-slate-700">{p.rationale}</p>}
              <p className="text-[11px] text-slate-500">Policy: {p.reason}</p>
              {p.result && (
                <p className={`font-mono text-[10px] ${p.result.error ? 'text-red-700' : 'text-emerald-700'}`}>
                  {p.result.error ? `failed: ${p.result.error}` : [
                    'executed',
                    p.result.outcome && `outcome ${p.result.outcome}`,
                    p.result.diceRoll != null && `d20 ${p.result.diceRoll}`,
                    p.result.controls?.length && `controls ${p.result.controls.join(', ')}`,
                    p.result.resolved != null && (p.result.resolved ? 'resolved' : 'not resolved'),
                  ].filter(Boolean).join(' · ')}
                </p>
              )}
              {p.approvalId && <p className="font-mono text-[10px] text-amber-800">approval {p.approvalId}</p>}
            </li>
          ))}
        </ul>
      </Block>

      {r.notifications?.length > 0 && (
        <Block title={`Notifications · ${r.notifications.length}`}>
          <ul className="space-y-1">
            {r.notifications.map((n, i) => (
              <li key={i} className="flex items-start gap-2 text-[11px]">
                <Bell className="mt-0.5 h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
                <span className={`rounded border px-1 font-mono text-[9px] font-semibold ${SEVERITY_STYLES[n.severity] || SEVERITY_STYLES.LOW}`}>{n.severity}</span>
                <span className="text-slate-700">{n.message}</span>
              </li>
            ))}
          </ul>
        </Block>
      )}
    </div>
  )
}

function Block({ title, right = null, children }) {
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h4 className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{title}</h4>
        {right}
      </div>
      {children}
    </section>
  )
}
