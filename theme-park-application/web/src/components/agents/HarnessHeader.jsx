import { useState } from 'react'
import {
  Play, Square, RefreshCw, OctagonX, ShieldCheck, Cpu, Workflow, Timer, Clock, UserRound, Database,
} from 'lucide-react'
import { Ago, StatusDot, fmt } from '../ops/ui'
import { ConfirmDialog, ModeBadge } from './ui'
import { useHarnessAction } from './useHarness'

/**
 * Header strip: harness state at a glance, the cycle controls, and the kill
 * switch. Pausing keeps agents reasoning and recording but turns every
 * decision into "observe", so nothing reaches the park.
 */
export default function HarnessHeader({ status, operator, setOperator, onCycleDone }) {
  const [confirm, setConfirm] = useState(null) // 'pause' | 'resume' | 'stop'
  const by = operator || 'operator'

  const cycle = useHarnessAction(() => ({ path: '/api/harness/cycle', body: { by } }), {
    success: (c) => `Cycle finished: ${c.dispatched?.length ?? 0} dispatched, ${c.totals?.executed ?? 0} executed, ${c.totals?.approvals ?? 0} awaiting approval`,
    onDone: (c) => c?.id && onCycleDone?.(c.id),
  })
  const startStop = useHarnessAction((action) => ({ path: `/api/harness/${action}`, body: { by } }), {
    success: (_, action) => (action === 'start' ? 'Harness scheduler started' : 'Harness scheduler stopped'),
    timeoutMs: 20000,
  })
  const pause = useHarnessAction((action) => ({ path: `/api/harness/${action}`, body: { by } }), {
    success: (_, action) => (action === 'pause' ? 'Kill switch engaged: no agent action will execute' : 'Harness resumed: policy decisions apply again'),
    timeoutMs: 20000,
    onDone: () => setConfirm(null),
  })

  const s = status
  const paused = s.paused
  const effective = paused ? 'paused' : s.dryRun ? 'observe' : s.defaultMode
  const runState = !s.running ? 'off' : paused ? 'crit' : s.dryRun ? 'warn' : 'ok'

  return (
    <>
      <div className={`rounded-lg border bg-white shadow-sm ${paused ? 'border-red-500/50' : 'border-slate-200'}`}>
        {paused && (
          <div className="flex items-center gap-2 rounded-t-lg border-b border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-800">
            <OctagonX className="h-4 w-4" aria-hidden="true" />
            Kill switch engaged. Agents keep investigating and recording, but every action is observed only.
          </div>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 px-3 pt-3">
            <div className="flex items-center gap-2.5">
              <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand-500/15 text-brand-600">
                <Workflow className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <h1 className="text-lg font-semibold leading-tight tracking-tight text-slate-950">Agent Control</h1>
                <p className="text-[11px] text-slate-600">Orchestrator, {s.agents} specialists, policy-gated actions</p>
              </div>
            </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 rounded-md border border-slate-300 bg-slate-50/60 px-2 py-1" title="Recorded as the decider in the audit trail">
              <UserRound className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
              <span className="sr-only">Operator name</span>
              <input
                value={operator}
                onChange={(e) => setOperator(e.target.value.slice(0, 80))}
                placeholder="operator"
                className="w-24 bg-transparent text-xs text-slate-800 placeholder:text-slate-500 focus:outline-none"
              />
            </label>
            <button type="button" className="btn-primary" disabled={cycle.isPending || s.cycleInFlight} onClick={() => cycle.mutate()}>
              <RefreshCw className={`h-4 w-4 ${cycle.isPending || s.cycleInFlight ? 'animate-spin' : ''}`} aria-hidden="true" />
              {cycle.isPending ? 'Running cycle' : 'Run cycle now'}
            </button>
            {s.running ? (
              <button type="button" className="btn-secondary" disabled={startStop.isPending} onClick={() => setConfirm('stop')}>
                <Square className="h-3.5 w-3.5" aria-hidden="true" /> Stop
              </button>
            ) : (
              <button type="button" className="btn-secondary" disabled={startStop.isPending} onClick={() => startStop.mutate('start')}>
                <Play className="h-3.5 w-3.5" aria-hidden="true" /> Start
              </button>
            )}
            {paused ? (
              <button type="button" onClick={() => setConfirm('resume')}
                className="inline-flex items-center gap-2 rounded-md border border-emerald-500/50 bg-emerald-500/10 px-3 py-1.5 text-sm font-semibold text-emerald-700 hover:bg-emerald-500/20">
                <Play className="h-4 w-4" aria-hidden="true" /> Resume actions
              </button>
            ) : (
              <button type="button" onClick={() => setConfirm('pause')}
                className="inline-flex items-center gap-2 rounded-md border border-red-500/60 bg-red-600 px-3 py-1.5 text-sm font-semibold text-white shadow-[0_0_0_3px_rgba(239,68,68,0.15)] hover:bg-red-500">
                <OctagonX className="h-4 w-4" aria-hidden="true" /> Kill switch
              </button>
            )}
          </div>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1.5 border-t border-slate-200 px-3 py-2 font-mono text-[11px] text-slate-600">
            <Fact icon={null} label="harness">
              <span className="inline-flex items-center gap-1.5 text-slate-800">
                <StatusDot status={runState} pulse />
                {s.running ? (s.cycleInFlight ? 'cycling' : 'running') : 'stopped'}
              </span>
            </Fact>
            <Fact icon={Cpu} label="engine">
              <span className="text-slate-800">{s.engine === 'llm' ? `llm · ${s.model || 'model'}` : 'rules'}</span>
            </Fact>
            <Fact icon={ShieldCheck} label="mode">
              {paused
                ? <span className="font-semibold text-red-700">PAUSED</span>
                : <ModeBadge mode={effective} />}
              {s.dryRun && !paused && <span className="text-amber-700">dry run</span>}
            </Fact>
            <Fact icon={Timer} label="every">
              <span className="text-slate-800">{fmt.age(s.intervalMs / 1000)}</span>
            </Fact>
            <Fact icon={Clock} label="last cycle">
              <span className="text-slate-800">{s.lastCycle ? <Ago at={s.lastCycle.startedAt} /> : 'never'}</span>
            </Fact>
            <Fact icon={Database} label="audit">
              <span className={s.persisted ? 'text-slate-800' : 'text-amber-700'} title={s.persistError || undefined}>
                {s.persisted ? 'persisted' : 'memory only'}
              </span>
            </Fact>
        </div>
      </div>

      <ConfirmDialog
        open={confirm === 'pause'}
        title="Engage the kill switch?"
        confirmLabel="Pause all agent actions"
        busy={pause.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => pause.mutate('pause')}
      >
        <p>Every proposed action, from every specialist, will be recorded as <span className="font-semibold text-slate-900">observed</span> and nothing will reach the park until you resume.</p>
        <p className="text-slate-600">Cycles keep running, so the audit trail shows what the agents would have done. Pending approvals stay in the queue, and a person can still approve them.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === 'resume'}
        title="Resume agent actions?"
        confirmLabel="Resume"
        tone="primary"
        busy={pause.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => pause.mutate('resume')}
      >
        <p>Policy decisions apply again from the next proposal: low-risk actions may execute without a person, according to each specialist&apos;s mode{s.dryRun ? ' (AGENT_DRY_RUN is still on, so everything stays observe-only)' : ''}.</p>
      </ConfirmDialog>
      <ConfirmDialog
        open={confirm === 'stop'}
        title="Stop the scheduler?"
        confirmLabel="Stop scheduler"
        tone="primary"
        busy={startStop.isPending}
        onCancel={() => setConfirm(null)}
        onConfirm={() => { startStop.mutate('stop'); setConfirm(null) }}
      >
        <p>No more scheduled cycles will run until you start it again. Manual cycles and specialist runs still work. To stop actions while keeping the agents watching, use the kill switch instead.</p>
      </ConfirmDialog>
    </>
  )
}

function Fact({ icon: Icon, label, children }) {
  return (
    <span className="flex items-center gap-1.5">
      {Icon && <Icon className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />}
      <span className="text-slate-500">{label}</span>
      {children}
    </span>
  )
}
