import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid,
} from 'recharts'
import { Cpu, Radio, AlertOctagon, Wrench, CalendarClock, Gauge, HeartPulse, Zap } from 'lucide-react'
import { StatusDot } from '../ops/ui'
import { Panel, Kpi, Table, SeverityPill, ScoreBar, StatusPill, Empty, fmt, CHART_COLORS, SEVERITY_COLORS, chart } from './ui'

function DueIn({ days }) {
  const tone = days <= 1 ? 'text-red-700' : days <= 7 ? 'text-amber-700' : 'text-slate-800'
  return <span className={tone}>{days}d</span>
}

export default function EngineeringView({ data }) {
  const { kpis } = data
  const fleet = data.fleet || []

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-8">
        <Kpi label="Avg asset health" icon={HeartPulse} value={kpis.avgAssetHealth ?? '—'}
          tone={kpis.avgAssetHealth == null ? 'neutral' : kpis.avgAssetHealth < 70 ? 'bad' : kpis.avgAssetHealth < 85 ? 'warn' : 'good'}
          hint={`${kpis.assetsBelow70} ride asset${kpis.assetsBelow70 === 1 ? '' : 's'} below 70`} />
        <Kpi label="Devices reporting" icon={Radio} value={`${fmt.num(kpis.reportingDevices)}/${fmt.num(kpis.devices)}`}
          tone={kpis.reportingPercent == null ? 'neutral' : kpis.reportingPercent < 90 ? 'warn' : 'good'}
          hint={kpis.lastTelemetryAt ? `last telemetry ${fmt.time(kpis.lastTelemetryAt)}` : 'No telemetry received'} />
        <Kpi label="Anomalies" icon={Cpu} value={fmt.num(kpis.anomalies.current)} delta={kpis.anomalies} goodWhen="down" />
        <Kpi label="Critical anomalies" icon={AlertOctagon} value={fmt.num(kpis.criticalAnomalies.current)} delta={kpis.criticalAnomalies} goodWhen="down"
          tone={kpis.criticalAnomalies.current > 0 ? 'bad' : 'neutral'} />
        <Kpi label="Pending maint." icon={Wrench} value={fmt.num(kpis.pendingMaintenance)} hint="Predicted failure still ahead" />
        <Kpi label="Due within 7d" icon={CalendarClock} value={fmt.num(kpis.dueWithin7Days)}
          tone={kpis.dueWithin7Days > 0 ? 'warn' : 'neutral'} hint="Pending alerts in the next week" />
        <Kpi label="Failures passed" icon={Gauge} value={fmt.num(kpis.predictedFailuresPassed)}
          tone={kpis.predictedFailuresPassed > 0 ? 'warn' : 'neutral'} hint="Failure date fell in this period" />
        <Kpi label="Park peak load" icon={Zap} value={kpis.parkPeakKw == null ? '—' : `${fmt.num(kpis.parkPeakKw)} kW`}
          hint="Sum of meter daily peaks" />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title={`Maintenance queue · ${data.maintenance.queue.length}`} subtitle="Soonest predicted failures first" className="xl:col-span-2" bodyClassName="">
          <Table
            rows={data.maintenance.queue}
            empty="No pending maintenance alerts"
            maxHeight="max-h-[22rem]"
            columns={[
              { key: 'severity', label: 'Sev', render: (r) => <SeverityPill severity={r.severity} /> },
              { key: 'deviceId', label: 'Asset', render: (r) => <span className="whitespace-nowrap font-mono text-[11px] text-slate-900">{r.deviceId}</span> },
              { key: 'alertType', label: 'Failure mode', render: (r) => <span className="capitalize">{fmt.label(r.alertType)}</span> },
              { key: 'area', label: 'Area', className: 'hidden md:table-cell', render: (r) => <span className="text-slate-600">{r.area || '—'}</span> },
              { key: 'daysUntil', label: 'Due in', align: 'right', render: (r) => <DueIn days={r.daysUntil} /> },
              { key: 'confidence', label: 'Conf', align: 'right', render: (r) => fmt.pct(r.confidence == null ? null : r.confidence * 100) },
              { key: 'raisedAt', label: 'Raised', align: 'right', className: 'hidden md:table-cell', render: (r) => <span className="text-slate-600">{fmt.short(r.raisedAt)}</span> },
            ]}
          />
        </Panel>

        <Panel title="Maintenance horizon" subtitle="Pending alerts by time to predicted failure" bodyClassName="">
          <div className="h-44 p-3">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.maintenance.horizon} margin={{ top: 5, right: 0, left: -18, bottom: 0 }}>
                <CartesianGrid {...chart.grid} />
                <XAxis dataKey="bucket" {...chart.axis} />
                <YAxis {...chart.axis} allowDecimals={false} />
                <Tooltip {...chart.tooltip} />
                <Legend {...chart.legend} />
                <Bar dataKey="alerts" name="All pending" fill={CHART_COLORS[1]} radius={[2, 2, 0, 0]} />
                <Bar dataKey="high" name="High severity" fill={CHART_COLORS[0]} radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
          <div className="border-t border-slate-200">
            <Table
              rows={data.maintenance.byAlertType}
              maxHeight="max-h-40"
              columns={[
                { key: 'alertType', label: 'Failure mode', render: (r) => <span className="capitalize">{fmt.label(r.alertType)}</span> },
                { key: 'pending', label: 'Pending', align: 'right' },
                { key: 'high', label: 'High', align: 'right', render: (r) => <span className={r.high ? 'text-orange-700' : 'text-slate-500'}>{r.high}</span> },
                { key: 'overdue', label: 'Passed', align: 'right', render: (r) => <span className={r.overdue ? 'text-amber-700' : 'text-slate-500'}>{r.overdue}</span> },
              ]}
            />
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Ride and structure asset health" subtitle={`${data.notes.healthScore} Hover an asset for its drivers.`} className="xl:col-span-2" bodyClassName="">
          <Table
            rows={data.assets}
            maxHeight="max-h-[26rem]"
            columns={[
              { key: 'reporting', label: 'Live', render: (r) => <StatusPill ok={r.reporting} okLabel="On" badLabel="Silent" /> },
              { key: 'deviceId', label: 'Asset', render: (r) => (
                <span className="block whitespace-nowrap" title={r.drivers.join('; ') || undefined}>
                  <span className="block font-mono text-[11px] text-slate-900">{r.deviceId}</span>
                  <span className="block text-[10px] text-slate-500">{fmt.label(r.deviceType)}</span>
                </span>
              ) },
              { key: 'zone', label: 'Zone', className: 'hidden lg:table-cell', render: (r) => <span className="whitespace-nowrap text-slate-600">{r.zone}</span> },
              { key: 'healthScore', label: 'Health', render: (r) => <ScoreBar score={r.healthScore} /> },
              { key: 'condition', label: 'Cond (drift)', align: 'right', render: (r) => (r.condition
                ? <span title={fmt.label(r.condition.metric)}>{fmt.dec(r.condition.currentAvg)} <span className={Math.abs(r.condition.driftPercent ?? 0) > 10 ? 'text-red-700' : 'text-slate-500'}>({r.condition.driftPercent == null ? '—' : `${r.condition.driftPercent > 0 ? '+' : ''}${r.condition.driftPercent}%`})</span></span>
                : '—') },
              { key: 'anomalies', label: 'Crit/hi', align: 'right', render: (r) => <><span className={r.anomalies.critical ? 'text-red-700' : 'text-slate-500'}>{r.anomalies.critical}</span><span className="text-slate-400">/</span><span className={r.anomalies.high ? 'text-orange-700' : 'text-slate-500'}>{r.anomalies.high}</span></> },
              { key: 'daysToNextFailure', label: 'Next fail', align: 'right', render: (r) => (r.daysToNextFailure == null ? '—' : <DueIn days={r.daysToNextFailure} />) },
            ]}
          />
        </Panel>

        <Panel title="Device fleet" subtitle={`Reporting in the last ${data.notes.reportingWindowMinutes ?? 15} min, by type`} bodyClassName="">
          {fleet.length === 0 ? <Empty /> : (
            <ul className="max-h-[26rem] divide-y divide-slate-200 overflow-y-auto scrollbar-thin text-xs">
              {fleet.map((t) => {
                const pct = t.devices ? (t.reporting / t.devices) * 100 : 0
                const status = t.reporting === t.devices ? 'ok' : t.reporting === 0 ? 'crit' : 'warn'
                return (
                  <li key={t.deviceType} className="flex items-center gap-2 px-3 py-1.5">
                    <StatusDot status={status} />
                    <span className="w-28 shrink-0 truncate capitalize text-slate-800">{fmt.label(t.deviceType)}</span>
                    <div className="h-1.5 flex-1 rounded bg-slate-200">
                      <div className={`h-1.5 rounded ${status === 'ok' ? 'bg-emerald-500' : status === 'warn' ? 'bg-amber-400' : 'bg-red-500'}`} style={{ width: `${pct}%` }} />
                    </div>
                    <span className="w-12 text-right font-mono tabular-nums text-slate-700">{t.reporting}/{t.devices}</span>
                  </li>
                )
              })}
            </ul>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Panel title="Anomaly load" subtitle="Daily anomalies across all devices">
          {data.anomalies.daily.length === 0 ? <Empty /> : (
            <div className="h-60">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data.anomalies.daily} margin={{ top: 5, right: 10, left: -12, bottom: 0 }}>
                  <CartesianGrid {...chart.grid} />
                  <XAxis dataKey="day" tickFormatter={fmt.day} {...chart.axis} minTickGap={20} />
                  <YAxis {...chart.axis} allowDecimals={false} />
                  <Tooltip {...chart.tooltip} />
                  <Legend {...chart.legend} />
                  <Line type="monotone" dataKey="anomalies" name="All" stroke={CHART_COLORS[0]} dot={false} strokeWidth={2} />
                  <Line type="monotone" dataKey="critical" name="Critical" stroke={SEVERITY_COLORS.CRITICAL} dot={false} strokeWidth={2} strokeDasharray="4 2" />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel title="Anomalies by device type">
          {data.anomalies.byDeviceType.length === 0 ? <Empty /> : (
            <div style={{ height: Math.max(260, data.anomalies.byDeviceType.length * 30) }}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.anomalies.byDeviceType.map((t) => ({ ...t, label: fmt.label(t.deviceType) }))} layout="vertical" margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid {...chart.gridV} />
                  <XAxis type="number" {...chart.axis} allowDecimals={false} />
                  <YAxis type="category" dataKey="label" {...chart.axis} width={124} interval={0} />
                  <Tooltip {...chart.tooltip} />
                  <Legend {...chart.legend} />
                  <Bar dataKey="anomalies" name="All" fill={CHART_COLORS[1]} />
                  <Bar dataKey="critical" name="Critical" fill={SEVERITY_COLORS.CRITICAL} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Panel title="Ride throughput and queues" subtitle="From guest movements: rides taken and wait times" bodyClassName="">
          <Table
            rows={data.rides}
            columns={[
              { key: 'attraction', label: 'Attraction', render: (r) => <span className="text-slate-900">{r.attraction}</span> },
              { key: 'area', label: 'Area', className: 'hidden sm:table-cell', render: (r) => <span className="text-slate-600">{r.area}</span> },
              { key: 'visits', label: 'Rides', align: 'right', render: (r) => fmt.num(r.visits) },
              { key: 'avgWaitMinutes', label: 'Avg wait', align: 'right', render: (r) => <span className={r.avgWaitMinutes >= 75 ? 'text-red-700' : r.avgWaitMinutes >= 45 ? 'text-amber-700' : ''}>{fmt.dec(r.avgWaitMinutes)}m</span> },
              { key: 'maxWaitMinutes', label: 'Max', align: 'right', render: (r) => `${fmt.num(r.maxWaitMinutes)}m` },
            ]}
          />
        </Panel>

        <Panel title="Energy demand" subtitle="Park-wide daily average and peak load (sum of meters)" bodyClassName="">
          {data.energy.daily.length === 0 ? <Empty /> : (
            <div className="h-52 p-3">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={data.energy.daily} margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid {...chart.grid} />
                  <XAxis dataKey="day" tickFormatter={fmt.day} {...chart.axis} minTickGap={20} />
                  <YAxis {...chart.axis} width={52} tickFormatter={(v) => fmt.num(v)} />
                  <Tooltip {...chart.tooltip} formatter={(v) => `${fmt.num(v)} kW`} />
                  <Legend {...chart.legend} />
                  <Line type="monotone" dataKey="peakKw" name="Peak" stroke={CHART_COLORS[0]} dot={false} strokeWidth={2} />
                  <Line type="monotone" dataKey="avgKw" name="Average" stroke={CHART_COLORS[1]} dot={false} strokeWidth={2} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
          <div className="border-t border-slate-200">
            <Table
              rows={data.energy.meters}
              maxHeight="max-h-40"
              columns={[
                { key: 'deviceId', label: 'Meter', render: (r) => <span className="font-mono text-[11px]">{r.deviceId}</span> },
                { key: 'zone', label: 'Zone', className: 'hidden sm:table-cell', render: (r) => <span className="text-slate-600">{r.zone}</span> },
                { key: 'avgKw', label: 'Avg kW', align: 'right', render: (r) => fmt.num(r.avgKw) },
                { key: 'peakKw', label: 'Peak kW', align: 'right', render: (r) => fmt.num(r.peakKw) },
                { key: 'loadFactorPercent', label: 'Load f.', align: 'right', render: (r) => fmt.pct(r.loadFactorPercent) },
              ]}
            />
          </div>
        </Panel>
      </div>
    </div>
  )
}
