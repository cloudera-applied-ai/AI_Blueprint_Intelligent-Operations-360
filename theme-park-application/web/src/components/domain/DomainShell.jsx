import { useQuery, keepPreviousData } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { RefreshCw } from 'lucide-react'
import { useSettings } from '../../contexts/SettingsContext'
import { apiGet } from '../../services/api'
import LiveStrip from '../ops/LiveStrip'
import { Ago, StatusPill } from '../ops/ui'
import { LoadingState, ErrorState, fmt } from '../park360/ui'

/**
 * The frame every operating-domain page shares: title and purpose, the
 * domain's status light from the Command Center, a period selector, the live
 * strip, and the page's own payload loaded once and handed to `children`.
 */

export const PERIODS = [
  { key: 'today', label: '24h' },
  { key: 'week', label: '7d' },
  { key: 'month', label: '30d' },
  { key: 'quarter', label: '90d' },
]

/** The Command Center payload, shared by every page that shows a domain light. */
export function useCommandCenter({ refetchInterval = 30000 } = {}) {
  const { settings } = useSettings()
  return useQuery({
    queryKey: ['command-center'],
    queryFn: ({ signal }) => apiGet(settings, '/api/ops/command-center', { signal, timeoutMs: 60000 }),
    refetchInterval,
    staleTime: 10000,
    enabled: Boolean(settings?.application?.endpoint),
  })
}

export default function DomainShell({ domain, title, icon: Icon, blurb, path, defaultPeriod = 'week', periods = PERIODS, actions = null, children }) {
  const { settings } = useSettings()
  const [params, setParams] = useSearchParams()
  const period = periods.some((p) => p.key === params.get('period')) ? params.get('period') : defaultPeriod
  const cc = useCommandCenter()
  const light = cc.data?.domains?.[domain]

  const { data, error, isLoading, isFetching, refetch, dataUpdatedAt } = useQuery({
    queryKey: ['domain', domain, period],
    queryFn: ({ signal }) => apiGet(settings, `${path}?period=${period}`, { signal, timeoutMs: 60000 }),
    refetchInterval: settings?.ui?.refreshInterval || 30000,
    staleTime: 15000,
    placeholderData: keepPreviousData,
    enabled: Boolean(settings?.application?.endpoint),
  })

  const setPeriod = (key) => {
    const next = new URLSearchParams(params)
    next.set('period', key)
    setParams(next, { replace: true })
  }

  return (
    <div className="space-y-3 text-slate-800">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {Icon && (
            <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-500/10">
              <Icon className="h-5 w-5 text-brand-600" aria-hidden="true" />
            </span>
          )}
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-slate-950">{title}</h1>
              {light && <StatusPill status={light.status} />}
            </div>
            <p className="text-xs text-slate-600">{light?.reason || blurb}</p>
          </div>
        </div>
        <div className="flex items-center gap-3 font-mono text-[11px] text-slate-600">
          {actions}
          {data && <span className="hidden sm:inline">updated <Ago at={dataUpdatedAt ? new Date(dataUpdatedAt).toISOString() : null} /></span>}
          {periods.length > 1 && (
            <div className="flex overflow-hidden rounded-md border border-slate-300" role="group" aria-label="Period">
              {periods.map((p) => (
                <button key={p.key} type="button" onClick={() => setPeriod(p.key)} aria-pressed={period === p.key}
                  className={`px-2.5 py-1 font-mono text-xs transition-colors ${period === p.key ? 'bg-brand-500 font-semibold text-white' : 'text-slate-700 hover:bg-slate-200'}`}>
                  {p.label}
                </button>
              ))}
            </div>
          )}
          <button type="button" onClick={() => { refetch(); cc.refetch() }} className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200" aria-label="Refresh now">
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      <LiveStrip settings={settings} />

      {!settings?.application?.endpoint ? (
        <ErrorState error="The Application endpoint is not configured." />
      ) : error && !data ? (
        <ErrorState error={error} />
      ) : !data || isLoading ? (
        <LoadingState label={`Loading ${title}`} />
      ) : (
        <>
          {data.window && (
            <p className="font-mono text-[11px] text-slate-500">
              window {fmt.time(data.window.from)} to {fmt.time(data.window.to)} · deltas vs the previous {data.window.days} day{data.window.days === 1 ? '' : 's'}
            </p>
          )}
          {children({ data, period, commandCenter: cc.data })}
        </>
      )}
    </div>
  )
}
