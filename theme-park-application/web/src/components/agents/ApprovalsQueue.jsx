import { useState } from 'react'
import { Check, X, ChevronDown, ChevronRight, AlertTriangle, Inbox, ExternalLink } from 'lucide-react'
import { Panel, Ago } from '../ops/ui'
import {
  AgentIcon, RiskBadge, ApprovalStatusBadge, ActionParams, Countdown, Empty, ErrorLine, targetOf, targetLabel, dateTime,
} from './ui'
import { useAllApprovals, useHarnessAction, usePendingApprovals } from './useHarness'

/**
 * The human-in-the-loop queue. Each card is one proposed action the policy
 * would not execute on its own. High-risk approvals take a second, explicit
 * confirmation step.
 */
export default function ApprovalsQueue({ operator, agentsById, onOpenRun }) {
  const pending = usePendingApprovals()
  const all = useAllApprovals()
  const [showDecided, setShowDecided] = useState(false)

  const rows = pending.data || []
  const decided = (all.data || []).filter((a) => a.status !== 'pending').slice(0, 15)

  return (
    <Panel
      title={`Approvals queue · ${rows.length} pending`}
      bodyClassName=""
      className={rows.length ? 'border-amber-400/40' : ''}
      right={rows.length > 0 && <span className="font-mono text-[11px] text-amber-700">awaiting a decision</span>}
    >
      {pending.error && !pending.data && <ErrorLine error={pending.error} />}
      {pending.isLoading && <Empty>Loading approvals…</Empty>}
      {!pending.isLoading && rows.length === 0 && !pending.error && (
        <div className="flex items-center justify-center gap-2 px-3 py-6 text-xs text-slate-500">
          <Inbox className="h-4 w-4" aria-hidden="true" />
          Nothing waiting on a person. Medium and high-risk proposals land here.
        </div>
      )}
      {rows.length > 0 && (
        <ul className="grid max-h-[760px] grid-cols-1 items-start gap-2 overflow-y-auto p-2 lg:grid-cols-2">
          {rows.map((a) => (
            <ApprovalCard key={a.id} approval={a} operator={operator} icon={agentsById[a.agentId]?.icon} onOpenRun={onOpenRun} />
          ))}
        </ul>
      )}

      <div className="border-t border-slate-200">
        <button
          type="button"
          onClick={() => setShowDecided((v) => !v)}
          className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-600 hover:text-slate-800"
          aria-expanded={showDecided}
        >
          {showDecided ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Recently decided · {decided.length}
        </button>
        {showDecided && (
          decided.length === 0 ? <Empty>No decided approvals yet.</Empty> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[640px] text-xs">
                <thead className="text-left text-[10px] uppercase tracking-wider text-slate-500">
                  <tr className="border-y border-slate-200">
                    <th className="px-3 py-1.5 font-medium">Decided</th>
                    <th className="px-3 py-1.5 font-medium">Agent</th>
                    <th className="px-3 py-1.5 font-medium">Action</th>
                    <th className="px-3 py-1.5 font-medium">Risk</th>
                    <th className="px-3 py-1.5 font-medium">Outcome</th>
                    <th className="px-3 py-1.5 font-medium">By / note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200/70">
                  {decided.map((a) => (
                    <tr key={a.id} className="text-slate-700">
                      <td className="whitespace-nowrap px-3 py-1.5 font-mono text-[11px] text-slate-600" title={dateTime(a.decidedAt || a.expiresAt)}>
                        <Ago at={a.decidedAt || a.expiresAt} />
                      </td>
                      <td className="px-3 py-1.5">{a.agentName}</td>
                      <td className="whitespace-nowrap px-3 py-1.5">
                        <span className="font-mono text-slate-900">{a.action?.type}</span>
                        <span className="text-slate-500"> @ {targetLabel(targetOf(a.action))}</span>
                      </td>
                      <td className="px-3 py-1.5"><RiskBadge risk={a.risk} /></td>
                      <td className="px-3 py-1.5">
                        <ApprovalStatusBadge status={a.status} />
                        {a.result?.outcome && <span className="ml-1.5 font-mono text-[10px] text-slate-600">{a.result.outcome}</span>}
                        {a.result?.error && <span className="ml-1.5 text-[10px] text-red-700">{a.result.error}</span>}
                      </td>
                      <td className="px-3 py-1.5 text-slate-600">
                        {a.decidedBy || '—'}{a.note && <span className="text-slate-500"> · {a.note}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        )}
      </div>
    </Panel>
  )
}

function ApprovalCard({ approval: a, operator, icon, onOpenRun }) {
  const [note, setNote] = useState('')
  const [confirming, setConfirming] = useState(false)
  const high = a.risk === 'high'
  const by = operator || 'operator'

  const decide = useHarnessAction(
    (verb) => ({ path: `/api/harness/approvals/${encodeURIComponent(a.id)}/${verb}`, body: { by, note: note.trim() || null } }),
    {
      success: (res) => (res.status === 'executed'
        ? `Approved and executed: ${a.action.type}${res.result?.outcome ? ` (${res.result.outcome})` : ''}`
        : res.status === 'failed' ? `Approved, but execution failed: ${res.result?.error || 'unknown error'}`
          : `Rejected: ${a.action.type}`),
    },
  )
  const busy = decide.isPending

  return (
    <li className={`flex flex-col gap-2 rounded-md border bg-slate-50/50 p-3 ${high ? 'border-red-500/40' : 'border-amber-400/30'}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded ${high ? 'bg-red-500/15 text-red-700' : 'bg-amber-400/10 text-amber-800'}`}>
            <AgentIcon icon={icon} />
          </span>
          <div className="min-w-0">
            <p className="truncate font-mono text-sm font-semibold text-slate-950">{a.action?.type}</p>
            <p className="truncate text-[11px] text-slate-600">
              {a.agentName} <span className="text-slate-400">·</span> target <span className="text-slate-800">{targetLabel(targetOf(a.action))}</span>
            </p>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <RiskBadge risk={a.risk} />
          <span className="text-[11px]"><Countdown to={a.expiresAt} /></span>
        </div>
      </div>

      <ActionParams action={a.action} />

      {a.rationale && <p className="text-xs leading-relaxed text-slate-700">{a.rationale}</p>}
      <p className="flex items-center gap-1.5 text-[11px] text-slate-600">
        <AlertTriangle className={`h-3.5 w-3.5 shrink-0 ${high ? 'text-red-600' : 'text-amber-700'}`} aria-hidden="true" />
        Needs approval: {a.reason}
      </p>
      <div className="flex items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
        <span>raised <Ago at={a.createdAt} /></span>
        {a.runId && (
          <button type="button" onClick={() => onOpenRun(a.runId)} className="inline-flex items-center gap-1 text-slate-600 hover:text-brand-700">
            run detail <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </button>
        )}
      </div>

      <input
        className="input-field py-1.5 text-xs"
        placeholder="Note for the audit trail (optional)"
        value={note}
        maxLength={300}
        onChange={(e) => setNote(e.target.value)}
        disabled={busy}
      />

      {confirming ? (
        <div className="space-y-2 rounded border border-red-500/50 bg-red-500/10 p-2">
          <p className="text-xs text-red-800">
            High-risk action. Approving executes <span className="font-mono font-semibold">{a.action.type}</span> on{' '}
            <span className="font-semibold">{targetLabel(targetOf(a.action))}</span> immediately.
          </p>
          <div className="flex gap-2">
            <button type="button" disabled={busy} onClick={() => decide.mutate('approve')}
              className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-md bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50">
              <Check className="h-3.5 w-3.5" aria-hidden="true" /> Confirm approval
            </button>
            <button type="button" className="btn-secondary flex-1 py-1 text-xs" disabled={busy} onClick={() => setConfirming(false)}>Back</button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <button type="button" className="btn-primary flex-1 py-1 text-xs" disabled={busy}
            onClick={() => (high ? setConfirming(true) : decide.mutate('approve'))}>
            <Check className="h-3.5 w-3.5" aria-hidden="true" /> Approve
          </button>
          <button type="button" className="btn-secondary flex-1 py-1 text-xs" disabled={busy} onClick={() => decide.mutate('reject')}>
            <X className="h-3.5 w-3.5" aria-hidden="true" /> Reject
          </button>
        </div>
      )}
    </li>
  )
}
