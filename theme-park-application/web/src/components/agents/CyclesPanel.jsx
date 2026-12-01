import { FileText, ChevronRight, Sparkles, ListChecks } from 'lucide-react'
import { Panel, Ago, StatusDot } from '../ops/ui'
import { Empty, ErrorLine, ms, dateTime } from './ui'

/** Totals as tiny coloured counters; zero counts are dimmed. */
export function Totals({ totals = {}, className = '' }) {
  const items = [
    ['executed', 'exec', 'text-emerald-700'],
    ['approvals', 'appr', 'text-amber-800'],
    ['observed', 'obs', 'text-slate-800'],
    ['blocked', 'block', 'text-red-700'],
    ['errors', 'err', 'text-red-600'],
  ]
  return (
    <span className={`inline-flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-[10px] ${className}`}>
      {items.map(([k, label, tone]) => {
        const v = totals[k] || 0
        return (
          <span key={k} className={v ? tone : 'text-slate-400'} title={k}>
            <span className="font-semibold tabular-nums">{v}</span> {label}
          </span>
        )
      })}
    </span>
  )
}

const escapeRe = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The rule-based briefing is one run-on paragraph ("Status CRIT. Park
 * Operations: ... Commercial: ... 3 action(s) executed, ..."). Break it at each
 * dispatched specialist's name so it scans; an LLM briefing is shown as written.
 */
export function BriefingText({ cycle }) {
  const text = cycle.briefing?.text || cycle.error || 'No briefing was written for this cycle.'
  const names = (cycle.dispatched || []).map((d) => d.name)
  if (cycle.briefing?.by !== 'rules' || !names.length) {
    return <p className="whitespace-pre-line text-[13px] leading-relaxed text-slate-800">{text}</p>
  }
  const re = new RegExp(`(?:^|\\s)(${names.map(escapeRe).join('|')}): `, 'g')
  const parts = []
  let last = 0
  let head = null
  let m
  while ((m = re.exec(text))) {
    if (head === null) head = text.slice(0, m.index).trim()
    else parts[parts.length - 1].body = text.slice(last, m.index).trim()
    parts.push({ name: m[1], body: '' })
    last = m.index + m[0].length
  }
  if (head === null) return <p className="text-[13px] leading-relaxed text-slate-800">{text}</p>
  let tail = text.slice(last).trim()
  let totals = null
  const t = tail.match(/^(.*?)\s*(\d+ action\(s\) executed.*)$/)
  if (t) { tail = t[1]; totals = t[2] }
  parts[parts.length - 1].body = tail
  return (
    <div className="space-y-1.5 text-[13px] leading-relaxed text-slate-800">
      {head && <p className="font-semibold text-slate-950">{head}</p>}
      <ul className="space-y-1">
        {parts.map((x) => (
          <li key={x.name} className="border-l-2 border-slate-300 pl-2">
            <span className="font-semibold text-slate-900">{x.name}.</span>{' '}
            <span className="text-slate-700">{x.body}</span>
          </li>
        ))}
      </ul>
      {totals && <p className="text-slate-600">{totals}</p>}
    </div>
  )
}

const cycleState = (c) => (c.status === 'error' ? 'crit' : c.status === 'running' ? 'warn' : c.totals?.errors ? 'warn' : 'ok')

export function LatestBriefing({ cycles, onOpenCycle, onOpenRun }) {
  const latest = (cycles.data || []).find((c) => c.status !== 'running') || null
  return (
    <Panel
      title="Shift briefing"
      right={latest && (
        <span className="flex items-center gap-2 font-mono text-[10px] text-slate-500">
          {latest.briefing?.by === 'llm' && <Sparkles className="h-3 w-3 text-brand-600" aria-hidden="true" />}
          {latest.briefing?.by || '—'} · <Ago at={latest.finishedAt || latest.startedAt} />
        </span>
      )}
    >
      {cycles.error && !cycles.data && <ErrorLine error={cycles.error} />}
      {!latest && !cycles.error && <Empty>{cycles.isLoading ? 'Loading…' : 'No cycle has run yet. Run one from the header.'}</Empty>}
      {latest && (
        <div className="space-y-3">
          <BriefingText cycle={latest} />
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 pt-2">
            <Totals totals={latest.totals} />
            <button type="button" onClick={() => onOpenCycle(latest.id)} className="inline-flex items-center gap-1 text-[11px] font-medium text-brand-600 hover:text-brand-700">
              Cycle detail <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          {latest.dispatched?.length > 0 && (
            <ul className="space-y-1">
              {latest.dispatched.map((d, i) => (
                <li key={d.agentId}>
                  <button type="button" onClick={() => (latest.runIds?.[i] ? onOpenRun(latest.runIds[i]) : onOpenCycle(latest.id))}
                    className="group flex w-full items-start gap-2 rounded px-1.5 py-1 text-left hover:bg-slate-200/60">
                    <ListChecks className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500 group-hover:text-brand-600" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="text-xs font-medium text-slate-900">{d.name}</span>
                      <span className="block truncate text-[11px] text-slate-600" title={d.reasons.join('; ')}>{d.reasons.join('; ')}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  )
}

export function CycleTimeline({ cycles, selectedId, onOpenCycle }) {
  const rows = cycles.data || []
  return (
    <Panel title={`Cycle timeline · ${rows.length}`} bodyClassName="">
      {cycles.error && !cycles.data && <ErrorLine error={cycles.error} />}
      {rows.length === 0 && !cycles.error && <Empty>{cycles.isLoading ? 'Loading…' : 'No cycles recorded.'}</Empty>}
      <ol className="max-h-[560px] divide-y divide-slate-200/70 overflow-y-auto">
        {rows.map((c) => (
          <li key={c.id}>
            <button type="button" onClick={() => onOpenCycle(c.id)}
              className={`flex w-full gap-2.5 px-3 py-2 text-left transition-colors hover:bg-slate-200/50 ${selectedId === c.id ? 'bg-brand-500/10 shadow-[inset_2px_0_0_0_#ff540c]' : ''}`}>
              <span className="mt-1"><StatusDot status={cycleState(c)} /></span>
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs text-slate-900">
                    <FileText className="h-3 w-3 text-slate-500" aria-hidden="true" />
                    <span className="font-medium" title={dateTime(c.startedAt)}>{new Date(c.startedAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span>
                    <span className="rounded bg-slate-200 px-1.5 py-px font-mono text-[10px] text-slate-700">{c.trigger}</span>
                    {c.paused && <span className="rounded bg-red-500/15 px-1.5 py-px font-mono text-[10px] text-red-700">paused</span>}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-slate-500"><Ago at={c.startedAt} /></span>
                </span>
                <span className="block truncate text-[11px] text-slate-600">
                  {c.status === 'running' ? 'in progress' : c.dispatched?.length
                    ? `${c.dispatched.length} dispatched: ${c.dispatched.map((d) => d.name).join(', ')}`
                    : 'nothing needed dispatching'}
                </span>
                <span className="flex items-center justify-between gap-2">
                  <Totals totals={c.totals} />
                  <span className="font-mono text-[10px] text-slate-400">{c.engine} · {ms(c.tookMs)}</span>
                </span>
              </span>
            </button>
          </li>
        ))}
      </ol>
    </Panel>
  )
}
