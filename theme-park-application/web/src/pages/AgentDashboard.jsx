import { useCallback, useMemo, useState } from 'react'
import { KpiTile, fmt } from '../components/ops/ui'
import HarnessHeader from '../components/agents/HarnessHeader'
import ApprovalsQueue from '../components/agents/ApprovalsQueue'
import SpecialistsGrid from '../components/agents/SpecialistsGrid'
import { LatestBriefing, CycleTimeline } from '../components/agents/CyclesPanel'
import AuditFeed from '../components/agents/AuditFeed'
import DetailDrawer from '../components/agents/DetailDrawer'
import { useCycles, useHarnessStatus, useOperator } from '../components/agents/useHarness'

/**
 * Agent Control — the operator console for the agent harness (server/harness).
 *
 * Each cycle the orchestrator reads the ops situation, dispatches the
 * specialists whose status lights are amber/red (or that are due a patrol),
 * passes every proposed action through policy (execute / approve / observe /
 * block) and writes a shift briefing. This page is where people govern that:
 * the kill switch, the approval queue, per-specialist mode, and the audit trail
 * behind every decision.
 */
export default function AgentDashboard() {
  const status = useHarnessStatus()
  const cycles = useCycles(25)
  const [operator, setOperator] = useOperator()
  const [stack, setStack] = useState([])
  const [filter, setFilter] = useState({ type: '', agentId: '' })

  const specialists = useMemo(() => status.data?.specialists || [], [status.data])
  const agentsById = useMemo(() => Object.fromEntries(specialists.map((s) => [s.id, s])), [specialists])

  const openRun = useCallback((id) => setStack((s) => [...s, { kind: 'run', id }]), [])
  const openCycle = useCallback((id) => setStack([{ kind: 'cycle', id }]), [])
  const push = useCallback((entry) => setStack((s) => [...s, entry]), [])
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), [])
  const close = useCallback(() => setStack([]), [])

  if (status.isLoading) {
    return <Shell><p className="py-16 text-center font-mono text-sm text-slate-600">Loading agent harness…</p></Shell>
  }
  if (!status.data) {
    return (
      <Shell>
        <p className="rounded border border-red-500/40 bg-red-500/10 p-4 font-mono text-sm text-red-700">
          Agent harness unavailable: {status.error?.message || 'the Application endpoint is not configured. Set it in Settings.'}
        </p>
      </Shell>
    )
  }

  const s = status.data
  const last = s.lastCycle
  const g = s.guardrails || {}
  const selectedCycle = stack[0]?.kind === 'cycle' ? stack[0].id : null

  return (
    <Shell>
      <HarnessHeader status={s} operator={operator} setOperator={setOperator} onCycleDone={openCycle} />

      {status.error && (
        <p className="rounded border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 font-mono text-[11px] text-amber-800">
          Refresh failed ({status.error.message}); showing the last known state.
        </p>
      )}

      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <KpiTile label="Pending approvals" value={fmt.num(s.pendingApprovals)}
          sub={s.pendingApprovals ? 'waiting on a person' : 'queue clear'}
          status={s.pendingApprovals ? 'warn' : 'ok'} />
        <KpiTile label="Specialists" value={`${s.enabledAgents}/${s.agents}`}
          sub={`enabled · ${s.concurrency} in parallel`}
          status={s.enabledAgents < s.agents ? 'warn' : null} />
        <KpiTile label="Last cycle executed" value={last ? fmt.num(last.totals?.executed) : '—'}
          sub={last ? `of ${last.totals?.proposals ?? 0} proposals · ${last.dispatched} dispatched` : 'no cycle yet'} />
        <KpiTile label="Last cycle observed" value={last ? fmt.num(last.totals?.observed) : '—'}
          sub={s.paused ? 'kill switch engaged' : s.dryRun ? 'AGENT_DRY_RUN on' : 'observe-mode agents'}
          status={s.paused ? 'crit' : s.dryRun ? 'warn' : null} />
        <KpiTile label="Last cycle blocked" value={last ? fmt.num(last.totals?.blocked) : '—'}
          sub={last ? `${last.totals?.errors ?? 0} run error(s)` : '—'}
          status={last?.totals?.errors ? 'crit' : null} />
        <KpiTile label="Guardrails" value={`${g.actionsPerAgentPerHour ?? '—'}/h`}
          sub={`per agent · cooldown ${fmt.age((g.targetCooldownMs || 0) / 1000)} · TTL ${fmt.age((g.approvalTtlMs || 0) / 1000)}`} />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <div className="min-w-0 space-y-3 xl:col-span-2">
          <ApprovalsQueue operator={operator} agentsById={agentsById} onOpenRun={openRun} />
          <SpecialistsGrid status={s} operator={operator} onOpenRun={openRun} />
        </div>
        <div className="min-w-0 space-y-3">
          <LatestBriefing cycles={cycles} onOpenCycle={openCycle} onOpenRun={openRun} />
          <CycleTimeline cycles={cycles} selectedId={selectedCycle} onOpenCycle={openCycle} />
        </div>
      </div>

      <AuditFeed filter={filter} setFilter={setFilter} specialists={specialists} agentsById={agentsById} onOpenRun={openRun} />

      <DetailDrawer stack={stack} onPush={push} onBack={back} onClose={close} agentsById={agentsById} />
    </Shell>
  )
}

function Shell({ children }) {
  return <div className="space-y-3 text-slate-800">{children}</div>
}
