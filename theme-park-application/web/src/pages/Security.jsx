import { useMemo } from 'react'
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from 'recharts'
import { ShieldAlert } from 'lucide-react'
import DomainShell from '../components/domain/DomainShell'
import IncidentQueue from '../components/incidents/IncidentQueue'
import {
  Panel, Kpi, Table, SeverityPill, StatusPill, Empty, fmt, SEVERITY_COLORS, CHART_COLORS, chart,
} from '../components/park360/ui'

/**
 * Security: altercations, restricted-area access and unattended bags, the
 * perimeter sensors, loitering picked up by the cameras, and whether every
 * camera is reporting.
 */

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']

export default function Security() {
  return (
    <DomainShell domain="security" title="Security" icon={ShieldAlert} path="/api/ops/security"
      blurb="Altercations, restricted access, unattended bags, perimeter breaches, loitering and camera coverage.">
      {({ data }) => <SecurityView data={data} />}
    </DomainShell>
  )
}

function SecurityView({ data }) {
  const { kpis } = data
  const byType = useMemo(() => data.byType.map((t) => ({ eventType: fmt.label(t.eventType), ...t.bySeverity })), [data.byType])
  const silent = data.cameras.filter((c) => !c.reporting)

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-8">
        <Kpi label="Security events" value={fmt.num(kpis.events.current)} delta={kpis.events} goodWhen="down" />
        <Kpi label="High / critical" value={fmt.num(kpis.serious.current)} delta={kpis.serious} goodWhen="down"
          tone={kpis.serious.current > 0 ? 'warn' : 'neutral'} />
        <Kpi label="Altercations" value={fmt.num(kpis.altercations.current)} delta={kpis.altercations} goodWhen="down" />
        <Kpi label="Restricted access" value={fmt.num(kpis.restrictedAccess.current)} delta={kpis.restrictedAccess} goodWhen="down" />
        <Kpi label="Unattended bags" value={fmt.num(kpis.unattendedBags.current)} delta={kpis.unattendedBags} goodWhen="down" />
        <Kpi label="Perimeter alarms" value={`${fmt.num(kpis.perimeterAlarms)}${kpis.perimeterAlarmsCapped ? '+' : ''}`}
          tone={kpis.perimeterAlarms > 0 ? 'warn' : 'neutral'} hint="Breach score above the sensor's baseline" />
        <Kpi label="Loitering alarms" value={fmt.num(kpis.loiteringAlarms)} hint="Camera dwell time far above normal" />
        <Kpi label="Camera coverage" value={fmt.pct(kpis.cameraCoveragePercent)}
          tone={kpis.cameraCoveragePercent != null && kpis.cameraCoveragePercent < 100 ? 'warn' : 'good'}
          hint={`${kpis.camerasReporting} of ${kpis.cameras} cameras reporting`} />
      </div>

      <IncidentQueue domain="security" title="Security incidents" compact showDomain={false} />

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Events by day" subtitle="All security events and the high/critical share" className="xl:col-span-2">
          {data.daily.length === 0 ? <Empty /> : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={data.daily} margin={{ top: 5, right: 0, left: -12, bottom: 0 }}>
                  <CartesianGrid {...chart.grid} />
                  <XAxis dataKey="day" tickFormatter={fmt.day} {...chart.axis} minTickGap={20} />
                  <YAxis {...chart.axis} allowDecimals={false} />
                  <Tooltip {...chart.tooltip} />
                  <Legend {...chart.legend} />
                  <Bar dataKey="events" name="Events" fill={CHART_COLORS[1]} radius={[2, 2, 0, 0]} />
                  <Bar dataKey="serious" name="High / critical" fill={CHART_COLORS[0]} radius={[2, 2, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel title="When it happens" subtitle="Events by hour of day (UTC), this period">
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.byHour} margin={{ top: 5, right: 0, left: -18, bottom: 0 }}>
                <CartesianGrid {...chart.grid} />
                <XAxis dataKey="hour" {...chart.axis} interval={2} />
                <YAxis {...chart.axis} allowDecimals={false} />
                <Tooltip {...chart.tooltip} labelFormatter={(h) => `${String(h).padStart(2, '0')}:00`} />
                <Bar dataKey="events" name="Events" fill={CHART_COLORS[0]} radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Events by type" subtitle="Stacked by severity">
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={byType} layout="vertical" margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                <CartesianGrid {...chart.gridV} />
                <XAxis type="number" {...chart.axis} allowDecimals={false} />
                <YAxis type="category" dataKey="eventType" {...chart.axis} width={110} />
                <Tooltip {...chart.tooltip} />
                <Legend {...chart.legend} />
                {SEVERITIES.map((s) => <Bar key={s} dataKey={s} stackId="sev" fill={SEVERITY_COLORS[s]} />)}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel title="Hotspots" subtitle="Security events by zone" bodyClassName="">
          <Table
            rows={data.byZone}
            maxHeight="max-h-64"
            columns={[
              { key: 'zone', label: 'Zone', render: (r) => <span>{r.zone}{!r.area && <span className="ml-1 text-[10px] text-slate-500">(non-guest)</span>}</span> },
              { key: 'events', label: 'Events', align: 'right', render: (r) => fmt.num(r.events) },
              { key: 'serious', label: 'Hi/crit', align: 'right', render: (r) => <span className={r.serious ? 'text-orange-700' : 'text-slate-500'}>{fmt.num(r.serious)}</span> },
            ]}
          />
        </Panel>

        <Panel title="Loitering" subtitle="Camera dwell-time alarms by zone" bodyClassName="">
          <Table
            rows={data.loitering}
            maxHeight="max-h-64"
            empty="No loitering alarms this period"
            columns={[
              { key: 'zone', label: 'Zone' },
              { key: 'alarms', label: 'Alarms', align: 'right', render: (r) => fmt.num(r.alarms) },
              { key: 'serious', label: 'Hi/crit', align: 'right', render: (r) => fmt.num(r.serious) },
              { key: 'maxDwellSeconds', label: 'Max dwell', align: 'right', render: (r) => `${fmt.num(r.maxDwellSeconds / 60)}m` },
            ]}
          />
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Recent events" subtitle="Worst first" className="xl:col-span-2" bodyClassName="">
          <Table
            rows={data.recent}
            maxHeight="max-h-80"
            empty="No security events this period"
            columns={[
              { key: 'severity', label: 'Sev', render: (r) => <SeverityPill severity={r.severity} /> },
              { key: 'eventType', label: 'Event', render: (r) => <span className="capitalize">{fmt.label(r.eventType)}</span> },
              { key: 'zone', label: 'Zone', className: 'hidden sm:table-cell' },
              { key: 'description', label: 'Detail', className: 'hidden lg:table-cell', render: (r) => <span className="block max-w-xs truncate text-slate-600" title={r.description}>{r.description}</span> },
              { key: 'timestamp', label: 'When', align: 'right', render: (r) => <span className="text-slate-600">{fmt.short(r.timestamp)}</span> },
            ]}
          />
        </Panel>

        <Panel title={`Cameras · ${silent.length} silent`} subtitle="Silent: no frame in 15 minutes" bodyClassName="">
          <Table
            rows={data.cameras}
            maxHeight="max-h-80"
            columns={[
              { key: 'reporting', label: 'State', render: (r) => <StatusPill ok={r.reporting} okLabel="Live" badLabel="Silent" /> },
              { key: 'deviceId', label: 'Camera', render: (r) => <span className="font-mono text-[11px]">{r.deviceId}</span> },
              { key: 'zone', label: 'Zone', className: 'hidden sm:table-cell' },
            ]}
          />
        </Panel>
      </div>

      {data.perimeter.length > 0 && (
        <Panel title="Perimeter alarms" subtitle="Breach score against the sensor's expected value" bodyClassName="">
          <Table
            rows={data.perimeter}
            maxHeight="max-h-64"
            columns={[
              { key: 'severity', label: 'Sev', render: (r) => <SeverityPill severity={r.severity} /> },
              { key: 'deviceId', label: 'Sensor', render: (r) => <span className="font-mono text-[11px]">{r.deviceId}</span> },
              { key: 'zone', label: 'Zone' },
              { key: 'breachScore', label: 'Score (exp)', align: 'right', render: (r) => <>{fmt.dec(r.breachScore)} <span className="text-slate-500">({fmt.dec(r.expected)})</span></> },
              { key: 'timestamp', label: 'When', align: 'right', render: (r) => <span className="text-slate-600">{fmt.short(r.timestamp)}</span> },
            ]}
          />
        </Panel>
      )}
    </div>
  )
}
