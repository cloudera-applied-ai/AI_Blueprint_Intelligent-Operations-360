import { useState } from 'react'
import { Play, ChevronDown, ChevronRight, RefreshCw, Search, Wrench as ToolIcon, Zap } from 'lucide-react'
import { Panel, Ago, StatusDot } from '../ops/ui'
import { AgentIcon, ModeBadge, RiskBadge, Segmented, Tag, Toggle } from './ui'
import { useHarnessAction } from './useHarness'

const MODE_OPTIONS = [
  { value: 'autonomous', label: 'Autonomous', title: 'Executes low and medium risk; high risk waits for a person' },
  { value: 'supervised', label: 'Supervised', title: 'Executes low risk; medium and high risk wait for a person' },
  { value: 'observe', label: 'Observe', title: 'Records proposals, never acts' },
]

const STAT_LABELS = [
  ['runs', 'runs'],
  ['proposals', 'proposed'],
  ['executed', 'executed'],
  ['approvalsRequested', 'queued'],
  ['blocked', 'blocked'],
  ['errors', 'errors'],
]

export default function SpecialistsGrid({ status, operator, onOpenRun }) {
  const specialists = status.specialists || []
  const enabled = specialists.filter((s) => s.enabled).length
  return (
    <Panel title={`Specialists · ${enabled}/${specialists.length} enabled`} bodyClassName="p-2">
      <div className="grid grid-cols-1 items-start gap-2 md:grid-cols-2">
        {specialists.map((s) => (
          <SpecialistCard key={s.id} agent={s} status={status} operator={operator} onOpenRun={onOpenRun} />
        ))}
      </div>
    </Panel>
  )
}

function SpecialistCard({ agent: a, status, operator, onOpenRun }) {
  const [open, setOpen] = useState(false)
  const by = operator || 'operator'

  const configure = useHarnessAction((patch) => ({ path: `/api/harness/agents/${a.id}`, method: 'PATCH', body: { ...patch, by } }), {
    success: (res, patch) => ('enabled' in patch
      ? `${a.name} ${res.enabled ? 'enabled' : 'disabled'}`
      : `${a.name} set to ${res.mode}`),
    timeoutMs: 20000,
  })
  const run = useHarnessAction(() => ({ path: `/api/harness/agents/${a.id}/run`, body: { by } }), {
    success: (r) => `${a.name}: ${r.proposals?.length ?? 0} proposal(s), ${r.status}`,
    onDone: (r) => r?.id && onOpenRun(r.id),
  })

  const differs = a.effectiveMode !== a.mode
  const why = status.dryRun ? 'dry run' : 'policy'
  const lastState = a.lastStatus === 'error' ? 'crit' : a.lastStatus === 'completed' ? 'ok' : a.lastStatus === 'running' ? 'warn' : 'off'

  return (
    <article className={`flex flex-col rounded-md border bg-slate-50/40 ${a.enabled ? 'border-slate-200' : 'border-slate-200/60 opacity-70'}`}>
      <div className="flex items-start gap-2.5 p-3 pb-2">
        <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-md ${a.enabled ? 'bg-brand-500/15 text-brand-600' : 'bg-slate-200 text-slate-500'}`}>
          <AgentIcon icon={a.icon} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate text-sm font-semibold text-slate-950">{a.name}</h3>
            <Toggle checked={a.enabled} label={`${a.enabled ? 'Disable' : 'Enable'} ${a.name}`} disabled={configure.isPending}
              onChange={(v) => configure.mutate({ enabled: v })} />
          </div>
          <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-slate-600" title={a.mission}>{a.mission}</p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 px-3">
        <Segmented label={`${a.name} mode`} value={a.mode} options={MODE_OPTIONS} disabled={configure.isPending}
          onChange={(mode) => configure.mutate({ mode })} />
        {differs && <ModeBadge mode={a.effectiveMode} prefix={`${why}: `} />}
        {status.paused && <span className="rounded border border-red-500/50 bg-red-500/15 px-1.5 py-px font-mono text-[10px] font-semibold uppercase text-red-700">paused</span>}
      </div>

      <dl className="mx-3 mt-2.5 grid grid-cols-6 divide-x divide-slate-200 rounded border border-slate-200 bg-slate-100/60">
        {STAT_LABELS.map(([k, label]) => {
          const v = a.stats?.[k] ?? 0
          const tone = k === 'errors' && v ? 'text-red-700' : k === 'blocked' && v ? 'text-amber-800' : k === 'executed' && v ? 'text-emerald-700' : 'text-slate-900'
          return (
            <div key={k} className="px-1 py-1 text-center">
              <dd className={`font-mono text-sm font-semibold tabular-nums ${tone}`}>{v}</dd>
              <dt className="truncate text-[9px] uppercase tracking-wide text-slate-500">{label}</dt>
            </div>
          )
        })}
      </dl>

      <div className="mx-3 mt-2 flex-1 rounded border border-slate-200/70 bg-slate-100/40 px-2 py-1.5">
        <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
          <span className="flex items-center gap-1.5">
            <StatusDot status={lastState} />
            {a.lastStatus || 'not run yet'}
          </span>
          {a.lastRunAt && <Ago at={a.lastRunAt} />}
        </div>
        <p className="mt-1 line-clamp-3 text-[11px] leading-snug text-slate-700" title={a.lastSummary || undefined}>
          {a.lastSummary || 'No run recorded since the harness started.'}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 p-3 pt-2">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-600 hover:text-slate-900">
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Playbook, tools and actions
        </button>
        <button type="button" className="btn-secondary shrink-0 whitespace-nowrap px-2 py-1 text-xs" disabled={run.isPending || !a.enabled}
          title={a.enabled ? 'Run this specialist now, outside the cycle' : 'Enable the specialist to run it'}
          onClick={() => run.mutate()}>
          {run.isPending ? <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
          {run.isPending ? 'Running' : 'Run now'}
        </button>
      </div>

      {open && <SpecialistDetail agent={a} />}
    </article>
  )
}

function SpecialistDetail({ agent: a }) {
  return (
    <div className="space-y-3 border-t border-slate-200 px-3 py-3 text-xs">
      {a.lights?.length > 0 && (
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-1 text-[10px] uppercase tracking-wider text-slate-500">Woken by</span>
          {a.lights.map((l) => <Tag key={l}>{l}</Tag>)}
        </div>
      )}
      <Section icon={Search} title="Detectors (rule playbook)">
        <ul className="space-y-1">
          {a.detectors.map((d) => (
            <li key={d.id}>
              <span className="font-medium text-slate-800">{d.name || d.id}</span>
              <span className="ml-1.5 font-mono text-[10px] text-slate-500">{d.id}</span>
              {d.description && <p className="text-[11px] text-slate-600">{d.description}</p>}
            </li>
          ))}
        </ul>
      </Section>
      <Section icon={ToolIcon} title="Tools">
        <div className="flex flex-wrap gap-1">
          {a.tools.map((t) => <Tag key={t} className="normal-case">{t}</Tag>)}
        </div>
      </Section>
      <Section icon={Zap} title="Allowed actions">
        <ul className="divide-y divide-slate-200/70 rounded border border-slate-200">
          {a.allowedActions.map((x) => (
            <li key={x.type} className="flex items-center justify-between gap-2 px-2 py-1">
              <span className="font-mono text-[11px] text-slate-800">{x.type}</span>
              <RiskBadge risk={x.risk} />
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}

function Section({ icon: Icon, title, children }) {
  return (
    <div>
      <p className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        <Icon className="h-3 w-3" aria-hidden="true" /> {title}
      </p>
      {children}
    </div>
  )
}
