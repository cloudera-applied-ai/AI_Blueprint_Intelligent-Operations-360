import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { Radio, RefreshCw } from 'lucide-react'
import LocationHeatmap from '../components/LocationHeatmap'
import UserFlowTracker from '../components/UserFlowTracker'
import WeatherForecast from '../components/WeatherForecast'
import { Panel, KpiTile, StatusPill, Ago, fmt } from '../components/ops/ui'
import { useWebSocket } from '../contexts/WebSocketContext'
import { useSettings } from '../contexts/SettingsContext'
import { apiGet } from '../services/api'

/**
 * Park view (formerly the default dashboard; Operations now owns "/").
 *
 * Live figures come from the generator (/api/live/*), which services/api.js
 * routes by prefix; the WebSocket replaces HTTP polling for them while it is
 * connected. Analytics come from this service. The previous version requested
 * /api/park/status, /api/areas, /api/movements/recent, /api/analytics/sentiment
 * and /api/cruise/status — paths from the old single-service API that no longer
 * exist — and displayed invented deltas ("+5.2%", 12% of revenue) beside them.
 *
 * Laid out like Operations: status and headline numbers first, then the
 * exceptions (long waits, crowded areas, weather) ahead of the raw feed.
 */
export default function Dashboard() {
  const { isConnected, parkData, realtimeMovements } = useWebSocket()
  const { settings } = useSettings()
  const liveFromSocket = Boolean(isConnected && parkData)
  const pollMs = settings?.ui?.refreshInterval || 30000
  const generatorReady = !!settings?.dataGenerator?.endpoint
  const appReady = !!settings?.application?.endpoint

  const { data: liveState, isLoading: statusLoading, refetch: refetchLive } = useQuery({
    queryKey: ['live', 'state'],
    queryFn: ({ signal }) => apiGet(settings, '/api/live/state', { signal, timeoutMs: 8000 }),
    refetchInterval: liveFromSocket ? false : pollMs,
    staleTime: 5000,
    enabled: generatorReady,
  })

  const { data: recentMovements, isLoading: movementsLoading } = useQuery({
    queryKey: ['live', 'movements', 10],
    queryFn: ({ signal }) => apiGet(settings, '/api/live/movements?minutes=10&limit=200', { signal, timeoutMs: 8000 }),
    refetchInterval: liveFromSocket ? false : pollMs,
    staleTime: 5000,
    enabled: generatorReady,
  })

  const { data: analytics, isLoading: analyticsLoading, isFetching: analyticsFetching, refetch: refetchAnalytics, dataUpdatedAt: analyticsUpdatedAt, error: analyticsError } = useQuery({
    queryKey: ['park', 'analytics', 'today'],
    queryFn: async ({ signal }) => {
      const [revenue, sentiment, attractions] = await Promise.all([
        apiGet(settings, '/api/analytics/revenue?period=today', { signal }),
        apiGet(settings, '/api/social/sentiment?period=today', { signal }),
        apiGet(settings, '/api/analytics/attractions?period=today&top=20', { signal }),
      ])
      return { revenue, sentiment, attractions }
    },
    refetchInterval: pollMs * 2,
    enabled: appReady,
  })

  const { data: cruiseStatus, isLoading: cruiseLoading, refetch: refetchCruise } = useQuery({
    queryKey: ['cruise', 'summary'],
    queryFn: async ({ signal }) => {
      const [fleet, issues] = await Promise.all([
        apiGet(settings, '/api/cruise/fleet', { signal }),
        apiGet(settings, '/api/cruise/issues?period=today&openOnly=true&top=500', { signal }),
      ])
      return { ships: fleet.length, openIssues: issues.length }
    },
    refetchInterval: pollMs * 2,
    enabled: appReady,
  })

  // The socket's park_state_update carries the same shape as /api/live/state.
  const live = useMemo(
    () => (liveFromSocket && typeof parkData.activeVisitors === 'number' ? parkData : liveState),
    [liveFromSocket, parkData, liveState]
  )

  const currentAreaData = live?.areaPopulation
  const currentRevenue = live?.revenueToday ?? analytics?.revenue?.totalRevenue
  const transactions = live?.transactions ?? analytics?.revenue?.transactions

  const attractions = useMemo(
    () => [...(analytics?.attractions || [])].sort((a, b) => (b.avgWaitMinutes || 0) - (a.avgWaitMinutes || 0)),
    [analytics?.attractions]
  )
  // Visit-weighted, so a single long wait at a quiet attraction does not
  // dominate; "longest" likewise ignores attractions with too few visits to say.
  const averageWaitTime = useMemo(() => {
    const visits = attractions.reduce((sum, a) => sum + (a.visits || 0), 0)
    if (!visits) return null
    return attractions.reduce((sum, a) => sum + (a.avgWaitMinutes || 0) * (a.visits || 0), 0) / visits
  }, [attractions])
  const longest = attractions.find((a) => a.visits >= MIN_VISITS) || attractions[0]
  const overLimit = attractions.filter((a) => a.avgWaitMinutes >= WAIT_CRIT).length

  const share = (k) => analytics?.sentiment?.breakdown?.find((b) => b.sentiment === k)?.sharePercent
  const positiveShare = share('positive')
  const negativeShare = share('negative')

  const parkStatus = !live ? 'off' : live.isOpen === false ? 'off' : 'ok'
  const refresh = () => { refetchLive(); refetchAnalytics(); refetchCruise() }

  return (
    <div className="space-y-3 text-slate-800">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight text-slate-950">Park</h1>
          <StatusPill status={parkStatus} />
          <span className="font-mono text-[11px] text-slate-600">{!live ? 'no live state' : live.isOpen === false ? 'park closed' : 'park open'}</span>
        </div>
        <div className="flex flex-wrap items-center gap-4 font-mono text-[11px] text-slate-600">
          <span className="flex items-center gap-1.5">
            <Radio className={`h-3.5 w-3.5 ${isConnected ? 'text-emerald-600' : 'text-slate-400'}`} aria-hidden="true" />
            {isConnected ? 'live feed' : `polling ${Math.round(pollMs / 1000)}s`}
          </span>
          <span>analytics <Ago at={analyticsUpdatedAt || null} /></span>
          <button type="button" onClick={refresh} className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200" aria-label="Refresh now">
            <RefreshCw className={`h-3.5 w-3.5 ${analyticsFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {analyticsError && (
        <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">
          Analytics unavailable: {analyticsError.message}
        </p>
      )}

      {/* KPI tiles */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <KpiTile label="Active visitors" value={statusLoading && !live ? '—' : fmt.num(live?.activeVisitors)}
          sub={live ? `${live.isOpen === false ? 'closed' : 'open'} · ${liveFromSocket ? 'live' : 'polled'}` : 'live feed unavailable'} />
        <KpiTile label="Revenue today" value={fmt.money(currentRevenue)}
          sub={transactions != null ? `${fmt.num(transactions)} txns` : 'unavailable'} />
        <KpiTile label="Avg wait" value={averageWaitTime == null ? '—' : `${fmt.dec(averageWaitTime)}m`}
          sub={attractions.length ? `visit-weighted · ${attractions.length} attractions` : analyticsLoading ? 'loading' : 'no attraction visits'}
          status={waitStatus(averageWaitTime)} />
        <KpiTile label="Longest wait" value={longest ? `${fmt.dec(longest.avgWaitMinutes)}m` : '—'}
          sub={longest ? `${longest.attraction} · ${longest.visits} visits` : 'no attraction visits'} status={waitStatus(longest?.avgWaitMinutes)} />
        <KpiTile label="Positive sentiment" value={fmt.pct(positiveShare)} to="/customers"
          sub={analytics?.sentiment ? `neg ${fmt.pct(negativeShare)} · ${fmt.num(analytics.sentiment.totalPosts)} posts` : 'unavailable'}
          status={negativeShare == null ? null : negativeShare >= 35 ? 'crit' : negativeShare >= 25 ? 'warn' : 'ok'} />
        <KpiTile label="Cruise fleet" value={cruiseLoading ? '—' : `${fmt.num(cruiseStatus?.ships)} ships`} to="/cruise"
          sub={cruiseStatus ? (cruiseStatus.openIssues > 0 ? `${fmt.num(cruiseStatus.openIssues)} open issues 24h` : 'no open issues') : 'unavailable'}
          status={cruiseStatus ? (cruiseStatus.openIssues > 0 ? 'warn' : 'ok') : null} />
      </div>

      {/* Exceptions first: waits and weather */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel
          title={`Attraction waits · 24h${overLimit ? ` · ${overLimit} over ${WAIT_CRIT}m` : ''}`}
          className="xl:col-span-2"
          bodyClassName=""
          right={<span className="hidden font-mono text-[11px] text-slate-500 sm:inline">warn {WAIT_WARN}m · crit {WAIT_CRIT}m</span>}
        >
          <AttractionTable rows={attractions} loading={analyticsLoading} />
        </Panel>

        <div className="space-y-3">
          <Panel title="Weather">
            <WeatherForecast />
          </Panel>
          <Panel title="Revenue mix · today" bodyClassName="">
            <RevenueMix revenue={analytics?.revenue} sentiment={analytics?.sentiment} />
          </Panel>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
        <Panel title="Guests by area · live" bodyClassName=""
          right={isConnected ? <span className="flex items-center gap-1.5 font-mono text-[11px] text-emerald-600"><span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />live</span> : null}>
          <LocationHeatmap data={currentAreaData} loading={statusLoading && !currentAreaData} />
        </Panel>

        <Panel title="Guest movements · last 10 min" className="xl:col-span-2" bodyClassName=""
          right={<Link to="/customers" className="text-[11px] text-brand-600 hover:underline">customers</Link>}>
          <UserFlowTracker
            data={realtimeMovements.length > 0 ? realtimeMovements : recentMovements}
            loading={movementsLoading && !recentMovements && realtimeMovements.length === 0}
            currentVisitorCount={live?.activeVisitors || 0}
            areaData={currentAreaData}
          />
        </Panel>
      </div>
    </div>
  )
}

/** Wait-time bands, matching the area table on Operations. */
const WAIT_WARN = 45
const WAIT_CRIT = 75
const MIN_VISITS = 3
function waitStatus(minutes) {
  if (minutes == null) return null
  return minutes >= WAIT_CRIT ? 'crit' : minutes >= WAIT_WARN ? 'warn' : 'ok'
}

function AttractionTable({ rows, loading }) {
  if (loading) return <p className="p-3 font-mono text-xs text-slate-600">Loading attractions…</p>
  if (!rows.length) return <p className="p-3 text-xs text-slate-600">No attraction visits in the last 24 hours.</p>
  const maxWait = Math.max(...rows.map((a) => a.maxWaitMinutes || a.avgWaitMinutes || 0), 1)
  return (
    <div className="max-h-[30rem] overflow-auto scrollbar-thin">
      <table className="w-full text-xs">
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
            <th className="px-3 py-1.5 font-medium">Attraction</th>
            <th className="hidden px-3 py-1.5 font-medium md:table-cell">Area</th>
            <th className="px-3 py-1.5 text-right font-medium">Visits</th>
            <th className="px-3 py-1.5 font-medium">Avg wait</th>
            <th className="px-3 py-1.5 text-right font-medium">Max</th>
            <th className="hidden px-3 py-1.5 text-right font-medium sm:table-cell">Avg stay</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {rows.map((a) => {
            const st = waitStatus(a.avgWaitMinutes)
            const tone = st === 'crit' ? 'bg-red-500' : st === 'warn' ? 'bg-amber-400' : 'bg-emerald-500'
            const text = st === 'crit' ? 'text-red-600' : st === 'warn' ? 'text-amber-700' : 'text-slate-800'
            return (
              <tr key={`${a.area}-${a.attraction}`} className={`hover:bg-slate-200/40 ${a.visits < MIN_VISITS ? 'opacity-60' : ''}`} title={a.visits < MIN_VISITS ? `fewer than ${MIN_VISITS} visits` : undefined}>
                <td className="max-w-[14rem] truncate px-3 py-1.5 text-slate-900" title={a.attraction}>{a.attraction}</td>
                <td className="hidden max-w-[10rem] truncate px-3 py-1.5 text-slate-600 md:table-cell">{a.area}</td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums">{fmt.num(a.visits)}</td>
                <td className="px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <div className="hidden h-1.5 w-28 rounded bg-slate-200 sm:block">
                      <div className={`h-1.5 rounded ${tone}`} style={{ width: `${Math.min(100, (a.avgWaitMinutes / maxWait) * 100)}%` }} />
                    </div>
                    <span className={`font-mono tabular-nums ${text}`}>{fmt.dec(a.avgWaitMinutes)}m</span>
                  </div>
                </td>
                <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-600">{fmt.num(a.maxWaitMinutes)}m</td>
                <td className="hidden px-3 py-1.5 text-right font-mono tabular-nums text-slate-600 sm:table-cell">{fmt.num(a.avgDurationMinutes)}m</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

const MIX_COLORS = ['bg-brand-500', 'bg-secondary-500', 'bg-emerald-500', 'bg-amber-400', 'bg-sky-400', 'bg-teal-400']
const SENTIMENT = [
  ['positive', 'bg-emerald-500', 'text-emerald-600'],
  ['neutral', 'bg-slate-500', 'text-slate-600'],
  ['negative', 'bg-red-500', 'text-red-600'],
]

function RevenueMix({ revenue, sentiment }) {
  if (!revenue) return <p className="p-3 text-xs text-slate-600">Revenue unavailable.</p>
  const byType = [...(revenue.byType || [])].sort((a, b) => b.revenue - a.revenue)
  const total = byType.reduce((sum, t) => sum + t.revenue, 0)
  return (
    <div className="text-xs">
      {byType.length ? (
        <>
          <div className="mx-3 mt-3 flex h-2 overflow-hidden rounded bg-slate-200">
            {byType.map((t, i) => (
              <div key={t.type} className={MIX_COLORS[i % MIX_COLORS.length]} style={{ width: `${total ? (t.revenue / total) * 100 : 0}%` }} title={`${t.type} ${fmt.money(t.revenue)}`} />
            ))}
          </div>
          <table className="mt-1 w-full">
            <tbody className="divide-y divide-slate-200">
              {byType.map((t, i) => (
                <tr key={t.type}>
                  <td className="px-3 py-1.5">
                    <span className="flex items-center gap-2 capitalize text-slate-800">
                      <span className={`h-2 w-2 rounded-sm ${MIX_COLORS[i % MIX_COLORS.length]}`} />{fmt.label(t.type)}
                    </span>
                  </td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-600">{fmt.num(t.transactions)} txns</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-600">avg {fmt.money(t.avgTransaction)}</td>
                  <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-900">{fmt.money(t.revenue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="p-3 text-slate-600">No purchases yet today.</p>
      )}
      {revenue.adjustmentCount > 0 && (
        <p className="border-t border-slate-200 px-3 py-1.5 font-mono text-[11px] text-amber-700">
          {fmt.num(revenue.adjustmentCount)} adjustments · {fmt.money(revenue.adjustmentRevenue)}
        </p>
      )}
      {sentiment?.breakdown?.length > 0 && (
        <div className="border-t border-slate-200 px-3 py-2">
          <p className="mb-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
            <span>Social sentiment · 24h</span>
            <span className="font-mono normal-case tracking-normal">net {fmt.dec(sentiment.netSentiment)}</span>
          </p>
          <div className="flex h-2 overflow-hidden rounded bg-slate-200">
            {SENTIMENT.map(([k, bg]) => {
              const b = sentiment.breakdown.find((x) => x.sentiment === k)
              return b ? <div key={k} className={bg} style={{ width: `${b.sharePercent}%` }} /> : null
            })}
          </div>
          <div className="mt-1.5 flex justify-between font-mono text-[11px]">
            {SENTIMENT.map(([k, , text]) => {
              const b = sentiment.breakdown.find((x) => x.sentiment === k)
              return <span key={k} className={text}>{k} {b ? fmt.pct(b.sharePercent) : '—'}</span>
            })}
          </div>
        </div>
      )}
    </div>
  )
}
