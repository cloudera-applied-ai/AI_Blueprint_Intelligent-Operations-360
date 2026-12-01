import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { ArrowRight, Boxes, Cpu, Database, GitBranch, RefreshCw, Snowflake, Workflow } from 'lucide-react'
import { useSettings } from '../../contexts/SettingsContext'
import { apiGet } from '../../services/api'
import { Ago, Panel, StatusDot, fmt } from '../ops/ui'

/**
 * The Cloudera data services, as the Application's connectors report them
 * (GET /api/platform/status, server/services/cloudera-platform.js). Throughput
 * and freshness are the rows that actually arrived in the last 15 minutes.
 */

const ICONS = { dataflow: Workflow, kafka: GitBranch, spark: Cpu, iceberg: Snowflake, impala: Database, cai: Boxes }

const STATE = {
  live: { status: 'ok', label: 'LIVE', text: 'text-emerald-700', ring: 'border-emerald-500/30 bg-emerald-500/5' },
  idle: { status: 'warn', label: 'IDLE', text: 'text-amber-700', ring: 'border-amber-400/40 bg-amber-400/5' },
  degraded: { status: 'crit', label: 'DEGRADED', text: 'text-red-700', ring: 'border-red-500/40 bg-red-500/5' },
}

export function usePlatformStatus() {
  const { settings } = useSettings()
  return useQuery({
    queryKey: ['platform-status'],
    queryFn: ({ signal }) => apiGet(settings, '/api/platform/status', { signal }),
    enabled: Boolean(settings?.application?.endpoint),
    refetchInterval: 15000,
    staleTime: 10000,
  })
}

export function ConnectorState({ state }) {
  const s = STATE[state] || STATE.idle
  return (
    <span className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-[11px] font-semibold ${s.ring} ${s.text}`}>
      <StatusDot status={s.status} pulse />
      {s.label}
    </span>
  )
}

function Metric({ label, value }) {
  const shown = typeof value === 'number' ? fmt.num(value) : /^\d{4}-\d\d-\d\dT/.test(String(value)) ? <Ago at={value} /> : value
  return (
    <div className="min-w-0">
      <dt className="truncate text-[10px] uppercase tracking-wider text-slate-500">{label}</dt>
      <dd className="truncate font-mono text-xs font-semibold tabular-nums text-slate-900">{shown}</dd>
    </div>
  )
}

/** Full panel for the Settings page: every connector, its figures and the topics. */
export function ClouderaConnectorsPanel({ className = '' }) {
  const { data, error, isFetching, refetch, dataUpdatedAt } = usePlatformStatus()
  const kafka = data?.connectors.find((c) => c.key === 'kafka')

  return (
    <Panel title="Cloudera Data Platform · connectors" className={className} bodyClassName=""
      right={(
        <div className="flex items-center gap-2">
          {data && <ConnectorState state={data.status} />}
          <button type="button" onClick={() => refetch()} disabled={isFetching} aria-label="Refresh connectors" title="Refresh connectors"
            className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200 disabled:opacity-50">
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      )}>
      {error && <p className="m-3 rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">Connector status unavailable: {error.message}</p>}
      {data && (
        <>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-1 border-b border-slate-200 px-3 py-2 text-xs text-slate-600">
            <span>Environment <span className="font-mono text-slate-900">{data.environment.name}</span></span>
            <span>Region <span className="font-mono text-slate-900">{data.environment.region}</span></span>
            <span>Data lake <span className="font-mono text-slate-900">{data.environment.dataLake}</span></span>
            <span>Ingest <span className="font-mono font-semibold text-slate-900">{fmt.num(data.throughput.perMinute)}</span> rows/min</span>
            <span>Newest row <span className="font-mono text-slate-900">{fmt.age(data.freshness.lagSeconds)}</span> old</span>
            <span className="ml-auto text-[11px] text-slate-500">checked <Ago at={dataUpdatedAt ? new Date(dataUpdatedAt).toISOString() : null} /></span>
          </div>

          <PipelineStrip connectors={data.connectors} />

          <div className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2 xl:grid-cols-3">
            {data.connectors.map((c) => {
              const Icon = ICONS[c.key] || Database
              return (
                <article key={c.key} className="rounded-md border border-slate-200 bg-white p-3">
                  <header className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      <Icon className="mt-0.5 h-4 w-4 shrink-0 text-brand-600" aria-hidden="true" />
                      <div className="min-w-0">
                        <h3 className="truncate text-sm font-semibold text-slate-900">{c.service}</h3>
                        <p className="truncate text-[11px] text-slate-500">{c.component} · <span className="font-mono">{c.resource}</span></p>
                      </div>
                    </div>
                    <ConnectorState state={c.status} />
                  </header>
                  <p className="mt-2 truncate text-xs text-slate-600" title={c.detail}>{c.detail}</p>
                  <dl className="mt-2 grid grid-cols-3 gap-2 border-t border-slate-100 pt-2">
                    {c.metrics.map((m) => <Metric key={m.label} label={m.label} value={m.value} />)}
                  </dl>
                </article>
              )
            })}
          </div>

          {kafka?.topics?.length > 0 && (
            <details className="border-t border-slate-200">
              <summary className="cursor-pointer px-3 py-2 text-xs font-medium text-slate-700 hover:text-slate-900">Kafka topics ({kafka.topics.length} event streams shown)</summary>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="text-[10px] uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="px-3 py-1.5 text-left font-medium">Topic</th>
                      <th className="px-3 py-1.5 text-right font-medium">Partitions</th>
                      <th className="px-3 py-1.5 text-right font-medium">Msg/min</th>
                      <th className="px-3 py-1.5 text-right font-medium">Lag</th>
                      <th className="px-3 py-1.5 text-right font-medium">Last message</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {kafka.topics.map((t) => (
                      <tr key={t.topic}>
                        <td className="px-3 py-1.5 font-mono text-slate-800">{t.topic}</td>
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums">{t.partitions}</td>
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums">{fmt.num(t.messagesPerMinute)}</td>
                        <td className="px-3 py-1.5 text-right font-mono tabular-nums">{fmt.num(t.consumerLag)}</td>
                        <td className="px-3 py-1.5 text-right text-slate-600"><Ago at={t.latest} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </>
      )}
      {!data && !error && <p className="p-3 text-xs text-slate-500">Connecting…</p>}
    </Panel>
  )
}

/** generator -> DataFlow -> Kafka -> Spark -> Iceberg -> Impala, one row. */
export function PipelineStrip({ connectors, compact = false }) {
  const order = ['dataflow', 'kafka', 'spark', 'iceberg', 'impala']
  const steps = order.map((k) => connectors.find((c) => c.key === k)).filter(Boolean)
  return (
    <ol className={`flex items-center gap-1 overflow-x-auto scrollbar-thin ${compact ? '' : 'border-b border-slate-200 px-3 py-2'}`}>
      <li className="flex shrink-0 items-center gap-1.5 rounded border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-700">
        <StatusDot status="ok" /> Generator
      </li>
      {steps.map((c) => (
        <li key={c.key} className="flex shrink-0 items-center gap-1">
          <ArrowRight className="h-3 w-3 text-slate-400" aria-hidden="true" />
          <span className="flex items-center gap-1.5 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] text-slate-700" title={c.detail}>
            <StatusDot status={(STATE[c.status] || STATE.idle).status} />
            {c.service.replace('Cloudera ', '')}
          </span>
        </li>
      ))}
    </ol>
  )
}

/** A compact card for the Command Center: status, throughput, link to Settings. */
export function PlatformCard() {
  const { data, error } = usePlatformStatus()
  return (
    <Panel title="Data platform" bodyClassName="space-y-2 p-3"
      right={<Link to="/settings" className="text-[11px] text-brand-600 hover:text-brand-700 hover:underline">connectors</Link>}>
      {error && <p className="text-xs text-red-700">{error.message}</p>}
      {data && (
        <>
          <div className="flex items-center justify-between gap-2">
            <ConnectorState state={data.status} />
            <span className="font-mono text-xs text-slate-700">{fmt.num(data.throughput.perMinute)} rows/min · {fmt.age(data.freshness.lagSeconds)} lag</span>
          </div>
          <PipelineStrip connectors={data.connectors} compact />
        </>
      )}
    </Panel>
  )
}
