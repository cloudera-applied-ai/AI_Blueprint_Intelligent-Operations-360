import { Wrench } from 'lucide-react'
import DomainShell from '../components/domain/DomainShell'
import IncidentQueue from '../components/incidents/IncidentQueue'
import AttractionBoard from '../components/command/AttractionBoard'
import EngineeringView from '../components/park360/EngineeringView'
import { Panel, Table, SeverityPill, fmt } from '../components/park360/ui'
import { RIDE_STATE } from '../components/command/AttractionBoard'

/**
 * Maintenance: the attractions and the equipment behind them. Ride state, the
 * predictive-maintenance work queue, asset health and energy demand.
 */
export default function Maintenance() {
  return (
    <DomainShell domain="maintenance" title="Maintenance" icon={Wrench} path="/api/ops/maintenance" defaultPeriod="month"
      blurb="Ride state, predicted failures, asset health, device telemetry and energy demand.">
      {({ data, commandCenter }) => (
        <div className="space-y-3">
          <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
            <IncidentQueue domain="maintenance" title="Maintenance incidents" compact showDomain={false} className="xl:col-span-2" />
            <AttractionBoard attractions={commandCenter?.attractions || []} />
          </div>
          {data.rides && <RideAvailability rides={data.rides} />}
          <EngineeringView data={data} />
          <Panel title={`Open maintenance alerts · ${data.alerts.length}`} subtitle="Soonest predicted failure first; resolved by the maintenance crew or a maintenance action" bodyClassName="">
            <Table
              rows={[...data.alerts].sort((a, b) => (a.daysUntilPredictedFailure ?? 1e9) - (b.daysUntilPredictedFailure ?? 1e9))}
              empty="No open maintenance alerts"
              columns={[
                { key: 'severity', label: 'Severity', render: (r) => <SeverityPill severity={r.severity} /> },
                { key: 'alertType', label: 'Alert', render: (r) => <span className="capitalize">{fmt.label(r.alertType)}</span> },
                { key: 'deviceId', label: 'Device', className: 'hidden md:table-cell', render: (r) => <span className="font-mono text-[11px]">{r.deviceId}</span> },
                { key: 'zone', label: 'Zone', className: 'hidden sm:table-cell' },
                {
                  key: 'daysUntilPredictedFailure', label: 'Days', align: 'right',
                  render: (r) => (
                    <span className={r.daysUntilPredictedFailure < 0 ? 'font-semibold text-red-600' : r.daysUntilPredictedFailure <= 1 ? 'text-amber-700' : ''}>
                      {fmt.dec(r.daysUntilPredictedFailure)}
                    </span>
                  ),
                },
                { key: 'confidence', label: 'Conf', align: 'right', render: (r) => fmt.pct((r.confidence || 0) * 100) },
                { key: 'predictedFailure', label: 'Predicted failure', align: 'right', className: 'hidden lg:table-cell', render: (r) => fmt.time(r.predictedFailure) },
              ]}
            />
          </Panel>
        </div>
      )}
    </DomainShell>
  )
}

/** Each attraction's availability, breakdowns and downtime over the period. */
function RideAvailability({ rides }) {
  const rows = [...rides].sort((a, b) => (a.availabilityPercent ?? 101) - (b.availabilityPercent ?? 101))
  const total = rides.reduce((t, r) => ({
    breakdowns: t.breakdowns + r.breakdowns, down: t.down + r.minutes.down + r.minutes.maintenance,
  }), { breakdowns: 0, down: 0 })
  const avail = rides.filter((r) => r.availabilityPercent != null)
  const mean = avail.length ? avail.reduce((s, r) => s + r.availabilityPercent, 0) / avail.length : null
  return (
    <Panel title="Ride availability" bodyClassName=""
      subtitle={`Open minutes over operating minutes. ${fmt.num(total.breakdowns)} breakdowns and ${fmt.num(total.down / 60)} hours down or in maintenance this period; average availability ${fmt.pct(mean)}`}>
      <Table
        rows={rows}
        maxHeight="max-h-96"
        columns={[
          { key: 'attraction', label: 'Attraction' },
          { key: 'area', label: 'Area', className: 'hidden md:table-cell', render: (r) => <span className="text-slate-600">{r.area}</span> },
          { key: 'status', label: 'Now', render: (r) => { const s = RIDE_STATE[r.status] || RIDE_STATE.open; return <span className={`font-semibold ${s.text}`}>{s.label}</span> } },
          { key: 'availabilityPercent', label: 'Availability', align: 'right', render: (r) => (
            <span className={r.availabilityPercent < 95 ? 'font-semibold text-red-600' : r.availabilityPercent < 98 ? 'text-amber-700' : ''}>{fmt.pct(r.availabilityPercent)}</span>
          ) },
          { key: 'breakdowns', label: 'Breakdowns', align: 'right', render: (r) => fmt.num(r.breakdowns) },
          { key: 'down', label: 'Down h', align: 'right', render: (r) => fmt.dec(r.minutes.down / 60) },
          { key: 'maintenance', label: 'Maint h', align: 'right', render: (r) => fmt.dec(r.minutes.maintenance / 60) },
          { key: 'lastBreakdown', label: 'Last breakdown', className: 'hidden lg:table-cell', render: (r) => (
            r.lastBreakdown ? <span className="text-slate-600">{fmt.short(r.lastBreakdown.at)} · {r.lastBreakdown.reason}</span> : <span className="text-slate-400">none</span>
          ) },
        ]}
      />
    </Panel>
  )
}
