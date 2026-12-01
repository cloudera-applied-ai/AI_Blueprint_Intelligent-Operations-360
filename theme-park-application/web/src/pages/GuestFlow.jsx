import { useMemo } from 'react'
import { ResponsiveContainer, BarChart, Bar, ComposedChart, Line, XAxis, YAxis, Tooltip, Legend, CartesianGrid, ReferenceLine } from 'recharts'
import { Users } from 'lucide-react'
import DomainShell from '../components/domain/DomainShell'
import IncidentQueue from '../components/incidents/IncidentQueue'
import ZoneMap from '../components/command/ZoneMap'
import { Panel, Kpi, Table, SeverityPill, Empty, fmt, CHART_COLORS, chart } from '../components/park360/ui'

/**
 * Guest flow: where guests are, how long they wait, when they arrive, and
 * where the cameras see crowds building.
 */

const PERIODS = [
  { key: 'today', label: '24h' },
  { key: 'week', label: '7d' },
  { key: 'month', label: '30d' },
]

export default function GuestFlow() {
  return (
    <DomainShell domain="guestFlow" title="Guest flow" icon={Users} path="/api/ops/guest-flow" defaultPeriod="today" periods={PERIODS}
      blurb="Where guests are, queue times, gate arrivals and crowding.">
      {({ data, commandCenter }) => <GuestFlowView data={data} zones={commandCenter?.zones || []} />}
    </DomainShell>
  )
}

function GuestFlowView({ data, zones }) {
  const t = data.thresholds
  const busiest = data.nowByArea.filter((a) => a.visitors >= t.minQueueGuests)
  const longest = busiest[0]
  const hourly = useMemo(() => data.hourly.guests.map((g, i) => ({
    hour: g.hour.slice(11, 16), guests: g.value, wait: data.hourly.avgWait[i]?.value ?? null,
  })), [data.hourly])
  const totalNow = data.nowByArea.reduce((s, a) => s + a.visitors, 0)
  const arrivals = data.arrivals.reduce((s, a) => s + a.visits, 0)
  const peakArrival = data.arrivals.reduce((m, a) => (a.visits > (m?.visits || 0) ? a : m), null)

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
        <Kpi label="Guests moving, last hour" value={fmt.num(totalNow)} hint="Distinct guests with a tracked movement" />
        <Kpi label="Longest average wait" value={longest ? `${fmt.dec(longest.avgWaitMinutes)}m` : '-'}
          tone={longest && longest.avgWaitMinutes >= t.waitCritMinutes ? 'bad' : longest && longest.avgWaitMinutes >= t.waitWarnMinutes ? 'warn' : 'neutral'}
          hint={longest ? longest.area : 'no queues in the last hour'} />
        <Kpi label="Crowding alarms, 24h" value={fmt.num(data.crowdAlarms.length)} tone={data.crowdAlarms.length ? 'warn' : 'neutral'}
          hint="Camera headcount far above normal" />
        <Kpi label="Arrivals" value={fmt.num(arrivals)} hint={peakArrival ? `peak at ${String(peakArrival.hour).padStart(2, '0')}:00` : null} />
        <Kpi label="Areas over 45m" value={fmt.num(busiest.filter((a) => a.avgWaitMinutes >= t.waitWarnMinutes).length)}
          hint={`of ${busiest.length} with queues`} />
      </div>

      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
        <Panel title="Where guests are" className="xl:col-span-2">
          <ZoneMap zones={zones} />
        </Panel>
        <Panel title="Waits now" subtitle={`Average wait by area, last hour (areas with ${t.minQueueGuests}+ guests)`}>
          {busiest.length === 0 ? <Empty message="No queues in the last hour" /> : (
            <div className="h-80">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={busiest} layout="vertical" margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid {...chart.gridV} />
                  <XAxis type="number" {...chart.axis} unit="m" />
                  <YAxis type="category" dataKey="area" {...chart.axis} width={120} />
                  <Tooltip {...chart.tooltip} formatter={(v, n) => [n === 'Avg wait' ? `${v} min` : v, n]} />
                  <ReferenceLine x={t.waitWarnMinutes} stroke="#f59e0b" strokeDasharray="4 3" />
                  <ReferenceLine x={t.waitCritMinutes} stroke="#ef4444" strokeDasharray="4 3" />
                  <Bar dataKey="avgWaitMinutes" name="Avg wait" fill={CHART_COLORS[0]} radius={[0, 2, 2, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
      </div>

      <IncidentQueue domain="guestFlow" title="Guest-flow incidents" compact showDomain={false} />

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Last 24 hours" subtitle="Guests moving per hour and the average wait" className="xl:col-span-2">
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <ComposedChart data={hourly} margin={{ top: 5, right: 0, left: -12, bottom: 0 }}>
                <CartesianGrid {...chart.grid} />
                <XAxis dataKey="hour" {...chart.axis} interval={2} />
                <YAxis yAxisId="left" {...chart.axis} allowDecimals={false} />
                <YAxis yAxisId="right" orientation="right" {...chart.axis} unit="m" width={40} />
                <Tooltip {...chart.tooltip} />
                <Legend {...chart.legend} />
                <Bar yAxisId="left" dataKey="guests" name="Guests" fill={CHART_COLORS[1]} radius={[2, 2, 0, 0]} />
                <Line yAxisId="right" type="monotone" dataKey="wait" name="Avg wait" stroke={CHART_COLORS[0]} dot={false} strokeWidth={2} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </Panel>

        <Panel title="Gate arrivals by hour" subtitle={`Entry times, ${data.period === 'today' ? 'last 7 days' : 'this period'}`}>
          <div className="h-64">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.arrivals} margin={{ top: 5, right: 0, left: -12, bottom: 0 }}>
                <CartesianGrid {...chart.grid} />
                <XAxis dataKey="hour" {...chart.axis} tickFormatter={(h) => `${h}:00`} interval={1} />
                <YAxis {...chart.axis} allowDecimals={false} />
                <Tooltip {...chart.tooltip} labelFormatter={(h) => `${String(h).padStart(2, '0')}:00`} />
                <Bar dataKey="visits" name="Arrivals" fill={CHART_COLORS[4]} radius={[2, 2, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Attractions" subtitle="Throughput and waits this period" className="xl:col-span-2" bodyClassName="">
          <Table
            rows={data.attractions}
            maxHeight="max-h-96"
            columns={[
              { key: 'attraction', label: 'Attraction' },
              { key: 'area', label: 'Area', className: 'hidden sm:table-cell', render: (r) => <span className="text-slate-600">{r.area}</span> },
              { key: 'visits', label: 'Riders', align: 'right', render: (r) => fmt.num(r.visits) },
              { key: 'avgWaitMinutes', label: 'Avg wait', align: 'right', render: (r) => (
                <span className={r.avgWaitMinutes >= t.waitCritMinutes ? 'font-semibold text-red-600' : r.avgWaitMinutes >= t.waitWarnMinutes ? 'text-amber-700' : ''}>{fmt.dec(r.avgWaitMinutes)}m</span>
              ) },
              { key: 'maxWaitMinutes', label: 'Max', align: 'right', render: (r) => `${fmt.num(r.maxWaitMinutes)}m` },
            ]}
          />
        </Panel>

        <Panel title="Crowding alarms" subtitle="Last 24 hours" bodyClassName="">
          <Table
            rows={data.crowdAlarms}
            maxHeight="max-h-96"
            empty="No crowding alarms in 24 hours"
            columns={[
              { key: 'severity', label: 'Sev', render: (r) => <SeverityPill severity={r.severity} /> },
              { key: 'zone', label: 'Zone' },
              { key: 'people', label: 'People (exp)', align: 'right', render: (r) => <>{fmt.num(r.people)} <span className="text-slate-500">({fmt.num(r.expected)})</span></> },
              { key: 'timestamp', label: 'When', align: 'right', render: (r) => <span className="text-slate-600">{fmt.short(r.timestamp)}</span> },
            ]}
          />
        </Panel>
      </div>
    </div>
  )
}
