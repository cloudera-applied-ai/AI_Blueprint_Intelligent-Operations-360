import { useMemo } from 'react'
import {
  ResponsiveContainer, ComposedChart, BarChart, Bar, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid, ReferenceArea,
} from 'recharts'
import { ShieldAlert, Siren, HeartPulse, Baby, Users, Droplets, ThermometerSun, Activity } from 'lucide-react'
import {
  Panel, Kpi, Table, SeverityPill, StatusPill, Empty, fmt, SEVERITY_COLORS, CHART_COLORS, chart,
} from './ui'

const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']
const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }

export default function SafetyHealthView({ data }) {
  const { kpis } = data

  const byType = useMemo(() => data.incidentsByType.map((t) => ({
    eventType: fmt.label(t.eventType), ...t.bySeverity,
  })), [data.incidentsByType])

  const crowding = useMemo(() => data.crowding.slice(0, 12), [data.crowding])

  // Worst first: severity, then most recent.
  const serious = useMemo(() => [...data.recentSeriousIncidents].sort((a, b) =>
    (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    || new Date(b.timestamp) - new Date(a.timestamp)), [data.recentSeriousIncidents])

  // Measures currently outside their limit lead the table.
  const environment = useMemo(() => [...data.environment].sort((a, b) =>
    (a.latestWithinLimit === false ? 0 : 1) - (b.latestWithinLimit === false ? 0 : 1)
    || (b.breachPercent ?? 0) - (a.breachPercent ?? 0)), [data.environment])
  const outsideNow = data.environment.filter((r) => r.latestWithinLimit === false).length

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-8">
        <Kpi label="Incidents" icon={ShieldAlert} value={fmt.num(kpis.incidents.current)} delta={kpis.incidents} goodWhen="down"
          hint={`${fmt.dec(kpis.incidentsPer1000Guests)} per 1,000 guests`} />
        <Kpi label="High / critical" icon={Siren} value={fmt.num(kpis.seriousIncidents.current)} delta={kpis.seriousIncidents} goodWhen="down"
          tone={kpis.seriousIncidents.direction === 'up' ? 'bad' : 'neutral'} hint="Serious incidents" />
        <Kpi label="Medical assists" icon={HeartPulse} value={fmt.num(kpis.medicalAssists.current)} delta={kpis.medicalAssists} goodWhen="down" />
        <Kpi label="Lost children" icon={Baby} value={fmt.num(kpis.lostChildren.current)} delta={kpis.lostChildren} goodWhen="down" />
        <Kpi label="Guests" icon={Users} value={fmt.num(kpis.guests.current)} delta={kpis.guests} goodWhen="up" hint="Distinct guests with a tracked movement" />
        <Kpi label="Env. compliance" icon={Droplets} value={fmt.pct(kpis.environmentalCompliancePercent)}
          tone={kpis.environmentalCompliancePercent != null && kpis.environmentalCompliancePercent < 95 ? 'warn' : 'neutral'}
          hint="Water, air and noise samples within limits" />
        <Kpi label="Heat-risk days" icon={ThermometerSun} value={fmt.num(kpis.heatRiskDays)}
          tone={kpis.heatRiskDays > 0 ? 'warn' : 'neutral'}
          hint={`≥ ${data.heat.thresholds.temperatureF}°F or UV ≥ ${data.heat.thresholds.uvIndex}`} />
        <Kpi label="Safety-crit anomalies" icon={Activity} value={`${fmt.num(kpis.safetyCriticalAnomalies)}${kpis.safetyCriticalAnomaliesCapped ? '+' : ''}`}
          tone={kpis.safetyCriticalAnomalies > 0 ? 'warn' : 'neutral'}
          hint="Brakes, structure, hydraulics, perimeter, water, air" />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Incidents vs guests and heat" subtitle="Daily incidents with temperature; shaded days exceed the heat threshold" className="xl:col-span-2">
          {data.daily.length === 0 ? <Empty /> : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={data.daily} margin={{ top: 5, right: 0, left: -12, bottom: 0 }}>
                  <CartesianGrid {...chart.grid} />
                  <XAxis dataKey="day" tickFormatter={fmt.day} {...chart.axis} minTickGap={20} />
                  <YAxis yAxisId="left" {...chart.axis} allowDecimals={false} />
                  <YAxis yAxisId="right" orientation="right" {...chart.axis} unit="°" width={40} />
                  <Tooltip {...chart.tooltip} formatter={(v, name) => [name === 'Temperature' ? `${v}°F` : v, name]} />
                  <Legend {...chart.legend} />
                  {data.heat.days.map((day) => (
                    <ReferenceArea key={day} yAxisId="left" x1={day} x2={day} fill="#ef4444" fillOpacity={0.12} />
                  ))}
                  <Bar yAxisId="left" dataKey="incidents" name="Incidents" fill={CHART_COLORS[1]} radius={[2, 2, 0, 0]} />
                  <Bar yAxisId="left" dataKey="serious" name="High / critical" fill={CHART_COLORS[0]} radius={[2, 2, 0, 0]} />
                  <Line yAxisId="right" type="monotone" dataKey="temperature" name="Temperature" stroke="#f59e0b" dot={false} strokeWidth={2} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel title={`High-severity incidents · ${serious.length}`} subtitle="Worst first, then most recent" bodyClassName="">
          {serious.length === 0 ? <p className="p-4 text-sm text-emerald-600">No high or critical incidents this period.</p> : (
            <ul className="max-h-[17.5rem] divide-y divide-slate-200 overflow-y-auto scrollbar-thin">
              {serious.map((r, i) => (
                <li key={`${r.id || r.timestamp}:${i}`} className="flex items-center gap-3 px-3 py-1.5 hover:bg-slate-200/40">
                  <SeverityPill severity={r.severity} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm capitalize text-slate-900">{fmt.label(r.eventType)}</p>
                    <p className="truncate text-[11px] text-slate-500">{r.zone || 'unknown zone'}</p>
                  </div>
                  <span className="shrink-0 whitespace-nowrap font-mono text-[11px] text-slate-500">{fmt.short(r.timestamp)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Incidents by type" subtitle="Stacked by severity">
          {byType.length === 0 ? <Empty /> : (
            <div className="h-72">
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
          )}
        </Panel>

        <Panel title="Incident hotspots" subtitle="Rate per 1,000 guests. Parking and perimeter have no guest count." bodyClassName="">
          <Table
            rows={data.incidentsByLocation}
            maxHeight="max-h-80"
            columns={[
              { key: 'location', label: 'Location', render: (r) => <span>{r.location}{!r.guestArea && <span className="ml-1 text-[10px] text-slate-500">(non-guest)</span>}</span> },
              { key: 'incidents', label: 'Inc', align: 'right', render: (r) => fmt.num(r.incidents) },
              { key: 'serious', label: 'Hi/crit', align: 'right', render: (r) => <span className={r.serious ? 'text-orange-700' : 'text-slate-500'}>{fmt.num(r.serious)}</span> },
              { key: 'medical', label: 'Med', align: 'right', render: (r) => fmt.num(r.medical) },
              { key: 'per1000Guests', label: '/1k', align: 'right', render: (r) => fmt.dec(r.per1000Guests) },
            ]}
          />
        </Panel>

        <Panel title="Safety-critical sensor anomalies" subtitle="Readings more than 3σ from the device's own baseline" bodyClassName="">
          <div className="flex flex-wrap gap-1.5 border-b border-slate-200 px-3 py-2">
            {data.safetyCriticalAnomalies.byDeviceType.map((t) => (
              <span key={t.deviceType} className={`rounded border px-2 py-0.5 font-mono text-[11px] ${t.critical ? 'border-red-500/40 text-red-700' : 'border-slate-300 text-slate-700'}`}>
                {fmt.label(t.deviceType)} <span className="text-slate-950">{t.count}</span>{t.critical ? <span> · {t.critical} crit</span> : null}
              </span>
            ))}
          </div>
          <Table
            rows={data.safetyCriticalAnomalies.recent}
            empty="No safety-critical anomalies this period"
            maxHeight="max-h-64"
            columns={[
              { key: 'severity', label: 'Sev', render: (r) => <SeverityPill severity={r.severity} /> },
              { key: 'deviceId', label: 'Device · metric', render: (r) => (
                <span className="block max-w-[11rem]" title={`${r.deviceId} · ${fmt.label(r.metric)}`}>
                  <span className="block truncate font-mono text-[11px] text-slate-900">{r.deviceId}</span>
                  <span className="block truncate text-[10px] text-slate-500">{fmt.label(r.metric)}</span>
                </span>
              ) },
              { key: 'observed', label: 'Obs (exp)', align: 'right', render: (r) => <>{fmt.dec(r.observed)} <span className="text-slate-500">({fmt.dec(r.expected)})</span></> },
              { key: 'timestamp', label: 'When', align: 'right', render: (r) => <span className="text-slate-600">{fmt.short(r.timestamp)}</span> },
            ]}
          />
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel
          title={`Environmental exposure · ${outsideNow} outside now`}
          subtitle="Share of samples outside the guest-safety limit, and whether the latest sample is within it. Outside-limit first."
          className="xl:col-span-2" bodyClassName=""
        >
          <Table
            rows={environment}
            maxHeight="max-h-[26rem]"
            columns={[
              { key: 'latestWithinLimit', label: 'Now', render: (r) => <StatusPill ok={r.latestWithinLimit} okLabel="Within" badLabel="Outside" /> },
              { key: 'label', label: 'Measure', render: (r) => <span title={r.limit.basis}>{r.label}</span> },
              { key: 'zone', label: 'Zone', render: (r) => <span className="text-slate-600">{r.zone}</span> },
              { key: 'limit', label: 'Limit', align: 'right', render: (r) => <span className="text-slate-600">{`${r.limit.min != null ? `${r.limit.min}–` : '≤ '}${r.limit.max} ${r.unit}`}</span> },
              { key: 'avg', label: 'Avg', align: 'right', render: (r) => fmt.dec(r.avg) },
              { key: 'max', label: 'Max', align: 'right', render: (r) => fmt.dec(r.max) },
              { key: 'breachPercent', label: 'Outside', align: 'right', render: (r) => <span className={r.breachPercent > 5 ? 'text-amber-700' : ''}>{fmt.pct(r.breachPercent)}</span> },
              { key: 'latest', label: 'Latest', align: 'right', render: (r) => <span className={r.latestWithinLimit === false ? 'text-red-700' : ''}>{fmt.dec(r.latest)}</span> },
            ]}
          />
        </Panel>

        <Panel title="Crowding" subtitle="Avg camera headcount and peak queue by zone (peaks saturate at sensor capacity)">
          {crowding.length === 0 ? <Empty /> : (
            <div className="h-[24rem]">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={crowding} layout="vertical" margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid {...chart.gridV} />
                  <XAxis type="number" {...chart.axis} />
                  <YAxis type="category" dataKey="zone" {...chart.axis} width={120} />
                  <Tooltip {...chart.tooltip} />
                  <Legend {...chart.legend} />
                  <Bar dataKey="avgPeople" name="Avg people" fill={CHART_COLORS[0]} />
                  <Bar dataKey="peakQueue" name="Peak queue" fill={CHART_COLORS[1]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
      </div>
    </div>
  )
}
