import { BookOpen, ClipboardCheck, Send, Zap } from 'lucide-react'
import { Link } from 'react-router-dom'
import { usePlaybooks } from '../components/incidents/useIncidents'
import { DOMAIN_META } from '../components/incidents/IncidentQueue'
import { Panel } from '../components/ops/ui'

/**
 * Playbooks: the response steps each kind of incident gets. Run them from an
 * incident; park actions go through the agent harness and its audit trail.
 */

const KIND = {
  manual: { icon: ClipboardCheck, label: 'Check' },
  dispatch: { icon: Send, label: 'Dispatch' },
  action: { icon: Zap, label: 'Park action' },
}

export default function Playbooks() {
  const { data, error, isLoading } = usePlaybooks()
  return (
    <div className="space-y-3 text-slate-800">
      <header className="flex items-start gap-3">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10">
          <BookOpen className="h-5 w-5 text-brand-600" aria-hidden="true" />
        </span>
        <div>
          <h1 className="text-lg font-semibold tracking-tight text-slate-950">Playbooks</h1>
          <p className="text-xs text-slate-600">
            The steps each incident gets. Run them from the incident in the <Link to="/incidents" className="text-brand-600 hover:underline">queue</Link>;
            park actions run on the control plane and are recorded in the <Link to="/agents" className="text-brand-600 hover:underline">agent harness</Link> audit trail.
            High-risk actions (lockdown, evacuation) ask for confirmation.
          </p>
        </div>
      </header>

      {error && <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-700">{error.message}</p>}
      {isLoading && <p className="py-12 text-center font-mono text-sm text-slate-500">Loading playbooks…</p>}

      {data && (
        <>
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {data.playbooks.map((p) => (
              <Panel key={p.key} title={p.title} bodyClassName="p-0">
                <ol className="divide-y divide-slate-100">
                  {p.steps.map((s, n) => {
                    const k = KIND[s.kind]
                    return (
                      <li key={s.id} className="flex items-start gap-2 px-3 py-2">
                        <span className="mt-0.5 w-4 shrink-0 text-right font-mono text-[11px] text-slate-400">{n + 1}</span>
                        <k.icon className={`mt-0.5 h-4 w-4 shrink-0 ${s.kind === 'action' ? 'text-brand-600' : 'text-slate-500'}`} aria-hidden="true" />
                        <div className="min-w-0">
                          <p className="text-sm text-slate-900">{s.label}</p>
                          <p className="text-[11px] text-slate-500">
                            {k.label}{s.kind === 'action' ? `: ${s.action}` : s.kind === 'dispatch' ? `: ${s.team}` : ''}
                            {s.when && s.when.length < 4 ? ` · ${s.when.join(', ').toLowerCase()} only` : ''}
                          </p>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              </Panel>
            ))}
          </div>

          <Panel title="Field teams">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {Object.entries(data.teams).map(([domain, teams]) => (
                <div key={domain}>
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">{DOMAIN_META[domain]?.label || domain}</p>
                  <ul className="mt-1 space-y-0.5 text-sm text-slate-800">
                    {teams.map((t) => <li key={t}>{t}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          </Panel>
        </>
      )}
    </div>
  )
}
