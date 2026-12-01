import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, Circle, ClipboardCheck, Play, Send, X, Zap } from 'lucide-react'
import { DOMAIN_META, SeverityTag, SlaClock, StatusTag } from './IncidentQueue'
import { useIncidentAction, usePlaybooks } from './useIncidents'

/**
 * One incident: what happened, its SLA, the playbook to work through, the
 * dispatch and resolve controls, and the timeline of everything done so far.
 */

const time = (v) => (v ? new Date(v).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '-')

const STEP_ICON = { manual: ClipboardCheck, dispatch: Send, action: Zap }

export default function IncidentDrawer({ incident: i, onClose }) {
  const playbooks = usePlaybooks()
  const teams = playbooks.data?.teams?.[i.domain] || []
  const [team, setTeam] = useState('')
  const [note, setNote] = useState('')
  const [confirm, setConfirm] = useState(null)
  const done = i.status === 'resolved'

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const ack = useIncidentAction(() => ({ path: `/api/incidents/${i.id}/acknowledge` }), { success: `${i.id} acknowledged` })
  const dispatch = useIncidentAction(({ team: t }) => ({ path: `/api/incidents/${i.id}/dispatch`, body: { team: t } }),
    { success: (d) => `${d.team} dispatched to ${d.id}` })
  const resolve = useIncidentAction(({ note: n }) => ({ path: `/api/incidents/${i.id}/resolve`, body: { note: n || undefined } }),
    { success: `${i.id} resolved`, onDone: () => setNote('') })
  const addNote = useIncidentAction(({ note: n }) => ({ path: `/api/incidents/${i.id}/note`, body: { note: n } }),
    { success: 'Note added', onDone: () => setNote('') })
  const step = useIncidentAction(({ stepId, confirm: c }) => ({ path: `/api/incidents/${i.id}/steps/${encodeURIComponent(stepId)}`, body: { confirm: c } }), {
    success: (d) => d.actionResult ? `Action ran${d.actionResult.outcome ? `: ${d.actionResult.outcome}` : ''}` : 'Step recorded',
    onDone: () => setConfirm(null),
  })

  const runStep = (s) => {
    step.mutate({ stepId: s.id }, {
      onError: (err) => { if (err.data?.needsConfirm) setConfirm(s) },
    })
  }

  const D = DOMAIN_META[i.domain]
  const busy = ack.isPending || dispatch.isPending || resolve.isPending || step.isPending || addNote.isPending

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby="incident-title">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-xl flex-col bg-white shadow-xl">
        <header className="border-b border-slate-200 px-4 py-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="flex items-center gap-2 font-mono text-[11px] text-slate-500">
                {i.id} {D && <span className="inline-flex items-center gap-1"><D.icon className="h-3 w-3" aria-hidden="true" />{D.label}</span>}
              </p>
              <h2 id="incident-title" className="mt-0.5 text-base font-semibold text-slate-950">{i.title}</h2>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                <SeverityTag severity={i.severity} />
                <StatusTag status={i.status} />
                <SlaClock incident={i} />
              </div>
            </div>
            <button type="button" onClick={onClose} className="rounded p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-800" aria-label="Close">
              <X className="h-5 w-5" />
            </button>
          </div>
        </header>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 scrollbar-thin">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
            <Item label="Where" value={[i.area, i.zone && i.zone !== i.area ? i.zone : null].filter(Boolean).join(' / ') || 'Unknown'} />
            <Item label="First reported" value={time(i.openedAt)} />
            <Item label="Reports" value={i.count} />
            <Item label="Owner" value={i.owner || 'unassigned'} />
            <Item label="Team" value={i.responders?.length
              ? i.responders.map((r) => `${r.staff || r.team} (${r.team}, ${String(r.status).replace('_', ' ')})`).join('; ')
              : i.team || 'not dispatched'} />
            <Item label="SLA" value={`ack ${i.sla.ackMinutes}m, resolve ${i.sla.resolveMinutes}m`} />
            {i.detail && <div className="col-span-2"><Item label="Detail" value={i.detail} /></div>}
            {i.resolution && <div className="col-span-2"><Item label="Resolution" value={i.resolution} /></div>}
          </dl>

          {!done && (
            <div className="flex flex-wrap items-center gap-2">
              {i.status === 'open' && (
                <button type="button" className="btn-primary" disabled={busy} onClick={() => ack.mutate()}>
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Acknowledge
                </button>
              )}
              <label htmlFor="dispatch-team" className="sr-only">Team</label>
              <select id="dispatch-team" value={team} onChange={(e) => setTeam(e.target.value)} className="input-field w-auto py-1.5 text-xs">
                <option value="">Dispatch a team…</option>
                {teams.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <button type="button" className="btn-secondary" disabled={!team || busy} onClick={() => dispatch.mutate({ team })}>
                <Send className="h-4 w-4" aria-hidden="true" /> Dispatch
              </button>
            </div>
          )}

          <section>
            <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              Playbook · {i.playbook.title}
            </h3>
            <ol className="space-y-1.5">
              {i.playbook.steps.map((s) => {
                const did = i.steps?.[s.id]
                const Icon = did ? CheckCircle2 : STEP_ICON[s.kind] || Circle
                return (
                  <li key={s.id} className={`flex items-start gap-2 rounded-md border px-2.5 py-2 ${did ? 'border-emerald-500/20 bg-emerald-500/5' : 'border-slate-200'}`}>
                    <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${did ? 'text-emerald-600' : s.kind === 'action' ? 'text-brand-600' : 'text-slate-500'}`} aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-slate-900">{s.label}</p>
                      <p className="text-[11px] text-slate-500">
                        {s.kind === 'action' ? `Park action: ${s.action}` : s.kind === 'dispatch' ? `Sends ${s.team}` : 'Check'}
                        {did ? ` · done ${time(did.at)} by ${did.by}${did.outcome ? `: ${did.outcome}` : ''}` : ''}
                      </p>
                    </div>
                    {!did && !done && (
                      <button type="button" disabled={busy} onClick={() => runStep(s)}
                        className="shrink-0 rounded border border-slate-300 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:border-brand-500 hover:text-brand-700 disabled:opacity-50">
                        {s.kind === 'action' ? <span className="inline-flex items-center gap-1"><Play className="h-3 w-3" aria-hidden="true" />Run</span> : s.kind === 'dispatch' ? 'Send' : 'Done'}
                      </button>
                    )}
                  </li>
                )
              })}
            </ol>
            {confirm && (
              <div role="alertdialog" aria-labelledby="confirm-title" className="mt-2 rounded-md border border-red-500/40 bg-red-500/10 p-2.5">
                <p id="confirm-title" className="flex items-center gap-2 text-sm font-medium text-red-800">
                  <AlertTriangle className="h-4 w-4" aria-hidden="true" /> {confirm.label}?
                </p>
                <p className="mt-1 text-xs text-red-800/80">This is a high-risk park action. It affects every guest in {i.area || i.zone || 'the area'}.</p>
                <div className="mt-2 flex justify-end gap-2">
                  <button type="button" className="btn-secondary" onClick={() => setConfirm(null)} autoFocus>Cancel</button>
                  <button type="button" disabled={busy} onClick={() => step.mutate({ stepId: confirm.id, confirm: true })}
                    className="inline-flex items-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-500">
                    Run it
                  </button>
                </div>
              </div>
            )}
          </section>

          <section>
            <label htmlFor="incident-note" className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-slate-600">
              {done ? 'Add a note' : 'Note or resolution'}
            </label>
            <textarea id="incident-note" value={note} onChange={(e) => setNote(e.target.value)} rows={2}
              className="input-field text-sm" placeholder="What happened, what was done" />
            <div className="mt-2 flex flex-wrap gap-2">
              <button type="button" className="btn-secondary" disabled={!note.trim() || busy} onClick={() => addNote.mutate({ note })}>Add note</button>
              {!done && (
                <button type="button" className="btn-primary" disabled={busy} onClick={() => resolve.mutate({ note })}>
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Resolve
                </button>
              )}
            </div>
          </section>

          <section>
            <h3 className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-600">Timeline</h3>
            <ol className="relative space-y-2 border-l border-slate-200 pl-4">
              {[...i.timeline].reverse().map((t, n) => (
                <li key={`${t.at}:${n}`} className="relative">
                  <span className="absolute -left-[1.3rem] top-1 h-2 w-2 rounded-full bg-slate-300 ring-2 ring-white" />
                  <p className="text-xs text-slate-900"><span className="font-semibold capitalize">{t.type}</span> · {t.by}</p>
                  {t.note && <p className="text-xs text-slate-600">{t.note}</p>}
                  <p className="font-mono text-[10px] text-slate-400">{time(t.at)}</p>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </aside>
    </div>
  )
}

function Item({ label, value }) {
  return (
    <div className="min-w-0">
      <dt className="text-[10px] uppercase tracking-wider text-slate-500">{label}</dt>
      <dd className="break-words text-slate-900">{value}</dd>
    </div>
  )
}
