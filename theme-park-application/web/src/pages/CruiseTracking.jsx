import { useState, useEffect, useCallback, useMemo } from 'react'
import { useSettings } from '../contexts/SettingsContext'
import { apiGet, apiFetch } from '../services/api'
import ChartRenderer from '../components/ChartRenderer'
import {
  MapPin,
  CheckCircle,
  TrendingUp,
  Zap,
  Target,
  Eye,
  MessageCircle,
  BarChart3,
  Shield,
  RefreshCw,
  X,
  Settings as SettingsIcon,
  ChevronRight,
} from 'lucide-react'
import { Link } from 'react-router-dom'
import { Panel, KpiTile, StatusDot, StatusPill, Ago, fmt, SEVERITY_STYLES } from '../components/ops/ui'

// /api/cruise/issues caps its result; at the cap the count is a lower bound.
const ISSUE_CAP = 500

const SERIES_COLORS = ['#ff540c', '#2563eb', '#22c55e', '#f59e0b', '#0284c7', '#0d9488', '#93c5fd', '#ffa372']
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW']
const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 }

/**
 * Navigation state is categorical, not health: none of these use the
 * emerald/amber/red status colours, which are reserved for ship health.
 */
const NAV_STATUS = {
  at_sea: { chip: 'border-secondary-400/40 text-secondary-700', bar: 'bg-secondary-500' },
  docked: { chip: 'border-sky-400/40 text-sky-700', bar: 'bg-sky-400' },
  anchored: { chip: 'border-slate-500 text-slate-700', bar: 'bg-slate-600' },
  arriving: { chip: 'border-teal-400/40 text-teal-700', bar: 'bg-teal-400' },
  departing: { chip: 'border-brand-400/40 text-brand-700', bar: 'bg-brand-500' },
}
const NAV_FALLBACK = { chip: 'border-slate-300 text-slate-600', bar: 'bg-slate-400' }
const navStyle = (status) => NAV_STATUS[status] || NAV_FALLBACK
const statusLabel = (status) => String(status || 'unknown').replace(/_/g, ' ')

/** Ship health from its open issues: any CRITICAL is crit, any HIGH is warn. */
const healthOf = (counts) => (!counts ? 'ok' : counts.CRITICAL ? 'crit' : counts.HIGH ? 'warn' : 'ok')

function NavChip({ status }) {
  return (
    <span className={`inline-block whitespace-nowrap rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${navStyle(status).chip}`}>
      {statusLabel(status)}
    </span>
  )
}

function SeverityTag({ severity, className = '' }) {
  return (
    <span className={`inline-block w-[4.5rem] shrink-0 rounded border px-1.5 py-0.5 text-center font-mono text-[10px] font-semibold ${SEVERITY_STYLES[severity] || SEVERITY_STYLES.LOW} ${className}`}>
      {severity}
    </span>
  )
}

/**
 * The four analysis tabs share one server route, /api/ai/insight with topic
 * "cruise", and differ only in the focus instruction. The server grounds each
 * call in the cruise tourism analytics.
 */
const AI_TABS = [
  {
    id: 'insights', name: 'Key Insights', icon: Eye, heading: 'Fleet Operations Analysis', accent: 'text-secondary-700',
    focus: 'Key insights about fleet performance, efficiency and passenger experience trends.'
  },
  {
    id: 'predictive', name: 'Predictions', icon: TrendingUp, heading: 'Predictive Analysis', accent: 'text-amber-700',
    focus: 'Likely operational challenges over the next 24-48 hours, based on the trends in the data.'
  },
  {
    id: 'optimization', name: 'Route Optimization', icon: Target, heading: 'Optimization Recommendations', accent: 'text-emerald-600',
    focus: 'Opportunities to improve cruise passenger conversion into park visits and spend per cruise guest.'
  },
  {
    id: 'risk', name: 'Risk Assessment', icon: Shield, heading: 'Risk Assessment & Mitigation', accent: 'text-sky-600',
    focus: 'Operational risks visible in the data, with mitigation recommendations.'
  }
]

// Shared function for parsing AI analysis content across all tabs
const parseAnalysisContent = (content) => {
  if (!content) return { text: "Analyzing current fleet operations and performance metrics...", charts: [] }

  const charts = []
  let cleanedContent = content

  // Method 1: Extract from proper ```json code blocks
  const codeBlockRegex = /```json\s*({[\s\S]*?})\s*```/g
  let match
  while ((match = codeBlockRegex.exec(content)) !== null) {
    try {
      const chartData = JSON.parse(match[1])
      if (chartData.type && chartData.data) {
        charts.push(chartData)
        cleanedContent = cleanedContent.replace(match[0], '')
      }
    } catch (error) {
      console.warn('Failed to parse code block JSON:', error)
    }
  }

  // Method 2: Extract from unformatted JSON (more aggressive parsing)
  if (charts.length === 0) {
    // Look for JSON-like structures that start with { and have "type" and "data"
    const jsonStructureRegex = /{\s*"type"\s*:\s*"[^"]+",[\s\S]*?"data"\s*:\s*{[\s\S]*?}/g
    while ((match = jsonStructureRegex.exec(content)) !== null) {
      try {
        // Try to fix common JSON issues
        let jsonStr = match[0]

        // Fix truncated backgroundColor arrays - complete them if they're incomplete
        jsonStr = jsonStr.replace(/"backgroundColor":\s*\[[^\]]*$/g, () => {
          const colorCount = (jsonStr.match(/"data":\s*\[[^\]]*\]/)?.[0] || '').split(',').length - 1
          const colors = SERIES_COLORS
          const colorArray = Array.from({length: colorCount}, (_, i) => `"${colors[i % colors.length]}"`).join(', ')
          return `"backgroundColor": [${colorArray}]`
        })

        // Fix other common truncation issues
        jsonStr = jsonStr.replace(/,\s*$/g, '') // Remove trailing commas

        // Ensure proper closing
        if (!jsonStr.endsWith('}')) {
          const openBraces = (jsonStr.match(/{/g) || []).length
          const closeBraces = (jsonStr.match(/}/g) || []).length
          const missingBraces = openBraces - closeBraces
          jsonStr += '}'.repeat(missingBraces)
        }

        const chartData = JSON.parse(jsonStr)
        if (chartData.type && chartData.data) {
          charts.push(chartData)
          cleanedContent = cleanedContent.replace(match[0], '')
        }
      } catch (error) {
        console.warn('Failed to parse JSON structure:', error, 'JSON:', match[0].substring(0, 200))
      }
    }
  }

  // Method 3: Handle the specific format from your example
  if (charts.length === 0) {
    // Look for the pattern: title followed by ```json on new line
    const titleJsonRegex = /([^\n]+)\s*```json\s*({[\s\S]*?)$/gm
    while ((match = titleJsonRegex.exec(content)) !== null) {
      try {
        const title = match[1].trim()
        let jsonStr = match[2]

        // Same fixing logic as above
        jsonStr = jsonStr.replace(/"backgroundColor":\s*\[[^\]]*$/g, () => {
          const colorCount = (jsonStr.match(/"data":\s*\[[^\]]*\]/)?.[0] || '').split(',').length - 1
          const colors = SERIES_COLORS
          const colorArray = Array.from({length: colorCount}, (_, i) => `"${colors[i % colors.length]}"`).join(', ')
          return `"backgroundColor": [${colorArray}]`
        })

        jsonStr = jsonStr.replace(/,\s*$/g, '')

        if (!jsonStr.endsWith('}')) {
          const openBraces = (jsonStr.match(/{/g) || []).length
          const closeBraces = (jsonStr.match(/}/g) || []).length
          const missingBraces = openBraces - closeBraces
          jsonStr += '}}'.repeat(missingBraces)
        }

        const chartData = JSON.parse(jsonStr)
        if (chartData.type && chartData.data) {
          chartData.title = chartData.title || title
          charts.push(chartData)
          cleanedContent = cleanedContent.replace(match[0], '')
        }
      } catch (error) {
        console.warn('Failed to parse title+JSON:', error)
      }
    }
  }

  // Clean up remaining JSON artifacts and chart data headers
  cleanedContent = cleanedContent
    .replace(/```json[\s\S]*?```/g, '') // Remove any remaining code blocks
    .replace(/\*\*Chart Data.*?\*\*/gi, '') // Remove chart data headers
    .replace(/Note: These charts.*$/s, '') // Remove note about charts
    .replace(/```json\s*{[\s\S]*$/g, '') // Remove incomplete JSON blocks
    .replace(/Ship Movement by Region\s*/g, '') // Remove specific headers
    .replace(/Average Speed by Cruise Line\s*/g, '')
    .trim()

  return { text: cleanedContent, charts }
}

// Helper functions for localStorage caching
const getCachedAnalysis = (key) => {
  try {
    const cached = localStorage.getItem(`cruise_${key}`)
    if (cached) {
      const parsed = JSON.parse(cached)
      // Check if cache is less than 5 minutes old
      if (Date.now() - parsed.timestamp < 5 * 60 * 1000) {
        return parsed.data
      }
    }
  } catch (error) {
    console.warn(`Failed to load cached ${key}:`, error)
  }
  return null
}

const setCachedAnalysis = (key, data) => {
  try {
    localStorage.setItem(`cruise_${key}`, JSON.stringify({
      data,
      timestamp: Date.now()
    }))
  } catch (error) {
    console.warn(`Failed to cache ${key}:`, error)
  }
}

export default function CruiseTracking() {
  const { settings } = useSettings()
  const [fleet, setFleet] = useState(null)
  const [fleetOps, setFleetOps] = useState({})
  const [openIssues, setOpenIssues] = useState(null)
  const [recentIssues, setRecentIssues] = useState(null)
  const [selectedShipId, setSelectedShipId] = useState(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [updatedAt, setUpdatedAt] = useState(null)
  const [error, setError] = useState(null)

  // Initialize AI state with cached data if available
  const [analyses, setAnalyses] = useState(() =>
    Object.fromEntries(AI_TABS.map((tab) => [tab.id, getCachedAnalysis(tab.id)]))
  )
  const [aiLoading, setAiLoading] = useState(false)
  const [aiUnavailable, setAiUnavailable] = useState(null)
  const [selectedAiTab, setSelectedAiTab] = useState('insights')

  const fetchAIInsights = useCallback(async () => {
    setAiLoading(true)
    try {
      const status = await apiGet(settings, '/api/ai/status')
      if (!status?.configured) {
        setAiUnavailable('No LLM is configured: choose a provider in Settings.')
        return
      }
      setAiUnavailable(null)

      const results = await Promise.all(AI_TABS.map((tab) =>
        apiFetch(settings, '/api/ai/insight', {
          method: 'POST',
          body: { topic: 'cruise', period: 'month', focus: tab.focus },
          timeoutMs: 90000
        })
      ))

      const next = {}
      results.forEach((res, i) => {
        const id = AI_TABS[i].id
        if (res.ok) {
          next[id] = res.data
          setCachedAnalysis(id, res.data)
        } else {
          next[id] = { error: res.error }
        }
      })
      setAnalyses((prev) => ({ ...prev, ...next }))
    } catch (err) {
      console.error('Error fetching AI insights:', err)
      setAiUnavailable(err.message)
    } finally {
      setAiLoading(false)
    }
  }, [settings])

  // Positions, speed and status are live from the generator; operations,
  // issues and AI analysis are historical and come from this service.
  const fetchFleetData = useCallback(async () => {
    setRefreshing(true)
    try {
      if (!settings.dataGenerator?.endpoint) {
        throw new Error('DataGenerator endpoint not configured. Please configure it in Settings.')
      }

      const [liveFleet, ops, open, recent] = await Promise.all([
        apiGet(settings, '/api/live/cruise/fleet'),
        apiGet(settings, '/api/cruise/fleet'),
        apiGet(settings, `/api/cruise/issues?openOnly=true&top=${ISSUE_CAP}`),
        apiGet(settings, '/api/cruise/issues?period=today&top=10')
      ])

      setFleet(liveFleet || [])
      setFleetOps(Object.fromEntries((ops || []).map((ship) => [ship.shipId, ship])))
      setOpenIssues(open || [])
      setRecentIssues(recent || [])
      setUpdatedAt(Date.now())
      setError(null)
    } catch (err) {
      setError(err.message)
      console.error('Error fetching fleet data:', err)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [settings])

  useEffect(() => {
    fetchFleetData()
    const interval = setInterval(fetchFleetData, 30000) // Update every 30 seconds
    return () => clearInterval(interval)
  }, [fetchFleetData])

  useEffect(() => {
    // Only fetch AI analysis if we don't have recent cached data for all tabs
    if (!AI_TABS.every((tab) => getCachedAnalysis(tab.id))) {
      fetchAIInsights()
    }
  }, [fetchAIInsights])

  const issues = useMemo(() => openIssues || [], [openIssues])

  // Per-ship open issue counts by severity.
  const issuesByShip = useMemo(() => issues.reduce((acc, issue) => {
    if (!acc[issue.shipId]) acc[issue.shipId] = { total: 0 }
    const s = acc[issue.shipId]
    s.total += 1
    s[issue.severity] = (s[issue.severity] || 0) + 1
    return acc
  }, {}), [issues])

  // Worst ships first: health, then open critical/high, then total, then name.
  const ships = useMemo(() => {
    const rank = { crit: 0, warn: 1, ok: 2 }
    return [...(fleet || [])].sort((a, b) => {
      const ia = issuesByShip[a.shipId]
      const ib = issuesByShip[b.shipId]
      return rank[healthOf(ia)] - rank[healthOf(ib)]
        || (ib?.CRITICAL || 0) - (ia?.CRITICAL || 0)
        || (ib?.HIGH || 0) - (ia?.HIGH || 0)
        || (ib?.total || 0) - (ia?.total || 0)
        || String(a.shipName).localeCompare(String(b.shipName))
    })
  }, [fleet, issuesByShip])

  const sortedOpen = useMemo(() => [...issues].sort((a, b) =>
    (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9)
    || (b.hoursOpen ?? 0) - (a.hoursOpen ?? 0)), [issues])

  if (loading) {
    return (
      <Shell>
        <p className="py-16 text-center font-mono text-sm text-slate-600">Loading cruise fleet…</p>
      </Shell>
    )
  }

  if (error && !fleet) {
    const isConfigError = error.includes('endpoint not configured')

    return (
      <Shell>
        <div className={`rounded-lg border p-4 ${isConfigError ? 'border-amber-400/40 bg-amber-400/10' : 'border-red-500/40 bg-red-500/10'}`}>
          <h3 className={`text-sm font-semibold ${isConfigError ? 'text-amber-800' : 'text-red-800'}`}>
            {isConfigError ? 'Configuration required' : 'Error loading fleet data'}
          </h3>
          <p className={`mt-1 font-mono text-xs ${isConfigError ? 'text-amber-700' : 'text-red-700'}`}>{error}</p>

          {isConfigError && (
            <div className="mt-3 border-t border-amber-400/20 pt-3 text-xs text-amber-800/90">
              <p className="font-medium">To fix this:</p>
              <ol className="mt-1 list-inside list-decimal space-y-0.5">
                <li>Check the Data Generator status on the Settings page</li>
                <li>Check GENERATOR_URL and GENERATOR_TOKEN on the application server</li>
                <li>Restart the application after changing them</li>
              </ol>
              <Link to="/settings" className="btn-secondary mt-3 text-xs">
                <SettingsIcon className="h-3.5 w-3.5" aria-hidden="true" /> Open Settings
              </Link>
            </div>
          )}
        </div>
      </Shell>
    )
  }

  const speeds = ships.map((ship) => ship.position?.speedKnots).filter(Number.isFinite)
  const avgSpeed = speeds.length ? speeds.reduce((sum, v) => sum + v, 0) / speeds.length : 0
  const statusDistribution = ships.reduce((acc, ship) => {
    const key = ship.position?.status || 'unknown'
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {})
  const atCap = issues.length >= ISSUE_CAP
  const openCountLabel = atCap ? `${ISSUE_CAP}+` : fmt.num(issues.length)
  const issuesBySeverity = issues.reduce((acc, issue) => {
    acc[issue.severity] = (acc[issue.severity] || 0) + 1
    return acc
  }, {})
  const occupancies = ships.map((s) => fleetOps[s.shipId]?.latest?.occupancyPercent).filter(Number.isFinite)
  const avgOccupancy = occupancies.length ? occupancies.reduce((a, b) => a + b, 0) / occupancies.length : null
  const sats = ships.map((s) => fleetOps[s.shipId]?.latest?.satisfaction).filter(Number.isFinite)
  const avgSat = sats.length ? sats.reduce((a, b) => a + b, 0) / sats.length : null
  const health = ships.reduce((acc, s) => { acc[healthOf(issuesByShip[s.shipId])] += 1; return acc }, { crit: 0, warn: 0, ok: 0 })
  const overall = health.crit ? 'crit' : health.warn ? 'warn' : 'ok'
  const inPort = (statusDistribution.docked || 0) + (statusDistribution.anchored || 0)
  const activeTab = AI_TABS.find((tab) => tab.id === selectedAiTab)
  const selectedShip = selectedShipId ? (fleet || []).find((s) => s.shipId === selectedShipId) : null

  return (
    <Shell>
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight text-slate-950">Cruise fleet</h1>
          <StatusPill status={overall} />
        </div>
        <div className="flex items-center gap-4 font-mono text-[11px] text-slate-600">
          <span className="hidden sm:inline">positions live · issues 30d</span>
          <span>updated <Ago at={updatedAt} /></span>
          <button type="button" onClick={fetchFleetData} className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200" aria-label="Refresh now">
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <p className="rounded border border-amber-400/40 bg-amber-400/10 px-3 py-2 font-mono text-xs text-amber-800">
          Showing the last good data; the latest refresh failed: {error}
        </p>
      )}

      {/* KPI tiles */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-8">
        <KpiTile label="Ships" value={fmt.num(ships.length)} sub={`${health.ok} ok · ${health.warn} warn · ${health.crit} crit`} status={overall} />
        <KpiTile label="At sea" value={fmt.num(statusDistribution.at_sea || 0)} sub={`${inPort} in port`} />
        <KpiTile label="Avg speed" value={`${fmt.dec(avgSpeed)} kt`} sub="across the fleet" />
        <KpiTile label="Avg occupancy" value={fmt.pct(avgOccupancy)} sub={avgSat != null ? `satisfaction ${avgSat.toFixed(2)} / 5` : 'no operations data'} />
        <KpiTile label="Open issues" value={openCountLabel} sub={atCap ? 'lower bound (result cap)' : 'last 30 days'}
          status={issues.length ? (issuesBySeverity.CRITICAL ? 'crit' : 'warn') : 'ok'} />
        <KpiTile label="Critical open" value={fmt.num(issuesBySeverity.CRITICAL || 0)} sub={`${fmt.num(issuesBySeverity.HIGH || 0)} high`}
          status={issuesBySeverity.CRITICAL ? 'crit' : issuesBySeverity.HIGH ? 'warn' : 'ok'} />
        <KpiTile label="Ships affected" value={`${fmt.num(Object.keys(issuesByShip).length)}/${fmt.num(ships.length)}`} sub="with an open issue" />
        <KpiTile label="Issues 24h" value={recentIssues?.length >= 10 ? '10+' : fmt.num(recentIssues?.length || 0)} sub="raised today" />
      </div>

      {/* Navigation status strip */}
      {ships.length > 0 && (
        <div className="rounded-lg border border-slate-200 bg-white shadow-sm px-3 py-2">
          <div className="flex h-2 overflow-hidden rounded bg-slate-200" aria-hidden="true">
            {Object.entries(statusDistribution).map(([status, n]) => (
              <div key={status} className={navStyle(status).bar} style={{ width: `${(n / ships.length) * 100}%` }} title={`${statusLabel(status)}: ${n}`} />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
            {Object.entries(statusDistribution).map(([status, n]) => (
              <span key={status} className="inline-flex items-center gap-1.5 text-slate-600">
                <span className={`h-2 w-2 rounded-sm ${navStyle(status).bar}`} aria-hidden="true" />
                <span className="capitalize">{statusLabel(status)}</span>
                <span className="font-mono tabular-nums text-slate-900">{n}</span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Body */}
      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title={`Fleet · ${ships.length} ships`} className="xl:col-span-2" bodyClassName=""
          right={<span className="font-mono text-[10px] text-slate-500">worst first · click a ship</span>}>
          <FleetTable ships={ships} fleetOps={fleetOps} issuesByShip={issuesByShip} onSelect={setSelectedShipId} />
        </Panel>

        <div className="min-w-0 space-y-3">
          <Panel title="Open issues by severity">
            <div className="grid grid-cols-4 gap-1 text-center">
              {SEVERITIES.map((k) => {
                const n = issuesBySeverity[k] || 0
                return (
                  <div key={k} className={`rounded border px-1 py-1.5 ${n ? SEVERITY_STYLES[k] : 'border-slate-200 text-slate-400'}`}>
                    <p className="font-mono text-lg font-semibold tabular-nums">{fmt.num(n)}</p>
                    <p className="text-[9px] uppercase tracking-wide opacity-80">{k}</p>
                  </div>
                )
              })}
            </div>
            <p className="mt-2 text-[11px] text-slate-500">Total {openCountLabel} open over the last 30 days</p>
          </Panel>

          <Panel title={`Open issues · ${openCountLabel}`} bodyClassName=""
            right={<span className="font-mono text-[10px] text-slate-500">severity, then age</span>}>
            <IssueList issues={sortedOpen} empty="No open issues." onSelect={setSelectedShipId} />
          </Panel>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
        <Panel title={`Raised in the last 24h · ${recentIssues?.length || 0}`} bodyClassName="">
          <IssueList issues={recentIssues || []} empty="No issues raised in the last 24 hours." showResolution onSelect={setSelectedShipId} />
        </Panel>

        {/* AI-Powered Insights Section */}
        <Panel
          title="AI fleet intelligence"
          className="xl:col-span-2"
          bodyClassName=""
          right={(
            <button
              type="button"
              onClick={fetchAIInsights}
              disabled={aiLoading}
              className="btn-secondary px-2 py-1 text-xs"
              title="Refresh AI Analysis"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${aiLoading ? 'animate-spin' : ''}`} />
              {aiLoading ? 'Analyzing…' : 'Refresh analysis'}
            </button>
          )}
        >
          <nav className="flex gap-1 overflow-x-auto border-b border-slate-200 px-2 scrollbar-thin" aria-label="Analysis">
            {AI_TABS.map((tab) => {
              const active = selectedAiTab === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSelectedAiTab(tab.id)}
                  aria-pressed={active}
                  className={`-mb-px inline-flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors ${
                    active ? 'border-brand-500 text-slate-950' : 'border-transparent text-slate-600 hover:border-slate-400 hover:text-slate-800'
                  }`}
                >
                  <tab.icon className={`h-3.5 w-3.5 ${active ? 'text-brand-600' : 'text-slate-500'}`} aria-hidden="true" />
                  {tab.name}
                </button>
              )
            })}
          </nav>
          <div className="p-3">
            {aiUnavailable ? (
              <div className="flex items-start gap-2 text-xs text-slate-600">
                <Zap className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                <p>AI analysis unavailable. <span className="font-mono text-slate-500">{aiUnavailable}</span></p>
              </div>
            ) : (
              <AnalysisTab tab={activeTab} analysis={analyses[activeTab.id]} loading={aiLoading} />
            )}
          </div>
        </Panel>
      </div>

      {/* Ship Detail Modal */}
      {selectedShip && (
        <ShipDetail
          ship={selectedShip}
          ops={fleetOps[selectedShip.shipId]}
          issues={sortedOpen.filter((i) => i.shipId === selectedShip.shipId)}
          onClose={() => setSelectedShipId(null)}
        />
      )}
    </Shell>
  )
}

function Shell({ children }) {
  return <div className="space-y-3 text-slate-800">{children}</div>
}

function OccupancyBar({ value }) {
  if (value == null) return <span className="font-mono text-slate-500">—</span>
  const tone = value > 100 ? 'bg-amber-400' : 'bg-brand-500'
  return (
    <div className="flex items-center justify-end gap-2">
      <div className="hidden h-1.5 w-14 rounded bg-slate-200 sm:block">
        <div className={`h-1.5 rounded ${tone}`} style={{ width: `${Math.min(100, value)}%` }} />
      </div>
      <span className={`w-12 text-right font-mono tabular-nums ${value > 100 ? 'text-amber-700' : ''}`}>{fmt.pct(value)}</span>
    </div>
  )
}

function IssueCounts({ counts }) {
  if (!counts) {
    return <span className="inline-flex items-center gap-1 text-emerald-600"><CheckCircle className="h-3.5 w-3.5" aria-hidden="true" /><span className="font-mono text-[11px]">clear</span></span>
  }
  const cls = { CRITICAL: 'text-red-700', HIGH: 'text-orange-700', MEDIUM: 'text-amber-800', LOW: 'text-slate-600' }
  return (
    <span className="inline-flex items-center justify-end gap-2 font-mono text-[11px] tabular-nums" title={SEVERITIES.map((k) => `${k} ${counts[k] || 0}`).join(' · ')}>
      {SEVERITIES.map((k) => (
        <span key={k} className={counts[k] ? cls[k] : 'text-slate-300'}>{counts[k] || 0}<span className="opacity-60">{k[0]}</span></span>
      ))}
    </span>
  )
}

function FleetTable({ ships, fleetOps, issuesByShip, onSelect }) {
  if (!ships.length) return <p className="p-4 text-xs text-slate-500">No ships reported by the live feed.</p>
  return (
    <div className="max-h-[36rem] overflow-auto scrollbar-thin">
      <table className="w-full text-xs">
        <thead className="sticky top-0 z-10 bg-slate-50">
          <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
            <th className="px-3 py-1.5 font-medium">Ship</th>
            <th className="px-3 py-1.5 font-medium">Nav</th>
            <th className="hidden px-3 py-1.5 font-medium lg:table-cell">Position</th>
            <th className="hidden px-3 py-1.5 font-medium md:table-cell">Destination</th>
            <th className="hidden px-3 py-1.5 text-right font-medium sm:table-cell">Speed</th>
            <th className="hidden px-3 py-1.5 text-right font-medium sm:table-cell">Occ</th>
            <th className="px-3 py-1.5 text-right font-medium">Open issues</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-200">
          {ships.map((ship) => {
            const counts = issuesByShip[ship.shipId]
            const occupancy = fleetOps[ship.shipId]?.latest?.occupancyPercent
            const p = ship.position || {}
            return (
              <tr key={ship.shipId} className="cursor-pointer hover:bg-slate-200/50" onClick={() => onSelect(ship.shipId)}>
                <td className="px-3 py-1.5">
                  <div className="flex items-center gap-2">
                    <StatusDot status={healthOf(counts)} pulse />
                    <div className="min-w-0">
                      <p className="truncate font-medium text-slate-900">{ship.shipName}</p>
                      <p className="truncate text-[11px] text-slate-500">{ship.cruiseLine}</p>
                    </div>
                  </div>
                </td>
                <td className="px-3 py-1.5"><NavChip status={p.status} /></td>
                <td className="hidden whitespace-nowrap px-3 py-1.5 font-mono text-[11px] tabular-nums text-slate-600 lg:table-cell">
                  {Number.isFinite(p.latitude) ? `${p.latitude.toFixed(3)}, ${p.longitude.toFixed(3)}` : '—'}
                </td>
                <td className="hidden px-3 py-1.5 text-slate-700 md:table-cell">{p.destination || '—'}</td>
                <td className="hidden whitespace-nowrap px-3 py-1.5 text-right font-mono tabular-nums sm:table-cell">
                  {fmt.dec(p.speedKnots ?? 0)}<span className="text-slate-500"> kt</span>
                  <span className="ml-1.5 hidden text-slate-500 xl:inline">{String(Math.round(p.heading ?? 0)).padStart(3, '0')}°</span>
                </td>
                <td className="hidden px-3 py-1.5 sm:table-cell"><OccupancyBar value={occupancy} /></td>
                <td className="whitespace-nowrap px-3 py-1.5 text-right"><IssueCounts counts={counts} /></td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function IssueList({ issues, empty, showResolution = false, onSelect }) {
  if (!issues.length) return <p className="p-4 text-sm text-emerald-600">{empty}</p>
  return (
    <ul className="max-h-[22rem] divide-y divide-slate-200 overflow-y-auto scrollbar-thin">
      {issues.map((issue) => (
        <li key={issue.id}>
          <button type="button" onClick={() => onSelect(issue.shipId)} className="flex w-full items-start gap-3 px-3 py-1.5 text-left hover:bg-slate-200/50">
            <SeverityTag severity={issue.severity} className="mt-0.5" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm text-slate-900">
                <span className="capitalize">{statusLabel(issue.issueType)}</span>
                <span className="ml-2 text-xs text-slate-600">{issue.shipName}</span>
              </p>
              <p className="truncate text-[11px] text-slate-500" title={issue.description}>
                {showResolution && issue.resolved
                  ? <span className="text-emerald-600">resolved{issue.resolvedBy ? ` by ${issue.resolvedBy}` : ''}</span>
                  : issue.description}
              </p>
            </div>
            <span className="shrink-0 text-right font-mono text-[11px] tabular-nums text-slate-500">
              {issue.resolved ? <Ago at={issue.timestamp} suffix="" /> : `${fmt.dec(issue.hoursOpen ?? 0)}h`}
            </span>
            <ChevronRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  )
}

function DetailField({ label, children, className = '' }) {
  return (
    <div className={className}>
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="mt-0.5 font-mono text-sm tabular-nums text-slate-900">{children}</p>
    </div>
  )
}

function ShipDetail({ ship, ops, issues, onClose }) {
  const latest = ops?.latest
  const specs = ops?.specs
  const p = ship.position || {}
  const counts = issues.reduce((acc, i) => { acc[i.severity] = (acc[i.severity] || 0) + 1; return acc }, {})
  const health = healthOf(issues.length ? counts : null)

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`${ship.shipName} details`}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-slate-300 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <StatusDot status={health} pulse />
            <div className="min-w-0">
              <h3 className="truncate text-base font-semibold text-slate-950">{ship.shipName}</h3>
              <p className="text-xs text-slate-600">{ship.cruiseLine} · <span className="font-mono">{ship.shipId}</span></p>
            </div>
            <NavChip status={p.status} />
          </div>
          <button type="button" onClick={onClose} className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200" aria-label="Close">
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="overflow-y-auto scrollbar-thin">
          <div className="grid grid-cols-2 gap-x-4 gap-y-3 p-4 sm:grid-cols-4">
            <DetailField label="Speed">{fmt.dec(p.speedKnots ?? 0)} kt</DetailField>
            <DetailField label="Heading">{String(Math.round(p.heading ?? 0)).padStart(3, '0')}°</DetailField>
            <DetailField label="Occupancy">{latest ? fmt.pct(latest.occupancyPercent) : '—'}</DetailField>
            <DetailField label="Satisfaction">{latest?.satisfaction != null ? `${latest.satisfaction} / 5` : '—'}</DetailField>
            <DetailField label="Position" className="col-span-2">
              <span className="inline-flex items-center gap-1"><MapPin className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                {Number.isFinite(p.latitude) ? `${p.latitude.toFixed(5)}, ${p.longitude.toFixed(5)}` : '—'}</span>
            </DetailField>
            <DetailField label="Destination" className="col-span-2"><span className="font-sans">{p.destination || '—'}</span></DetailField>
            {specs && (
              <>
                <DetailField label="Pax capacity">{fmt.num(specs.passengerCapacity)}</DetailField>
                <DetailField label="Crew">{fmt.num(specs.crew)}</DetailField>
                <DetailField label="Cabins">{fmt.num(specs.cabins)}</DetailField>
                <DetailField label="Tonnage (k GT)">{fmt.dec(specs.tonnage)}</DetailField>
              </>
            )}
          </div>

          <div className="border-t border-slate-200">
            <p className="px-4 pt-3 text-[11px] font-semibold uppercase tracking-wider text-slate-600">Open issues · {issues.length}</p>
            {issues.length ? (
              <ul className="mt-1 divide-y divide-slate-200">
                {issues.map((issue) => (
                  <li key={issue.id} className="flex items-start gap-3 px-4 py-1.5">
                    <SeverityTag severity={issue.severity} className="mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm capitalize text-slate-900">{statusLabel(issue.issueType)}</p>
                      <p className="truncate text-[11px] text-slate-500">{issue.description}</p>
                    </div>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500">{fmt.dec(issue.hoursOpen ?? 0)}h</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-4 py-3 text-sm text-emerald-600">No open issues.</p>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// Convert markdown-style formatting to compact React elements.
const formatTextContent = (content) => {
  const elements = []

  content.split('\n').forEach((line, index) => {
    if (line.trim() === '') {
      return // Skip empty lines to make text more compact
    } else if (line.match(/^\d+\.\s*\*\*.*?\*\*/)) {
      // Numbered items with bold titles
      const parts = line.split('**')
      elements.push(
        <div key={index} className="mb-2">
          <h6 className="text-sm font-semibold leading-tight text-slate-900">
            {parts[0]}<strong>{parts[1]}</strong>
          </h6>
          <p className="mt-0.5 text-sm text-slate-600">{parts[2]}</p>
        </div>
      )
    } else if (line.match(/^\*\*Recommendation:\*\*/)) {
      const text = line.replace(/^\*\*Recommendation:\*\*\s*/, '')
      elements.push(
        <div key={index} className="mb-2 border-l-2 border-brand-500 bg-brand-500/10 px-3 py-1.5">
          <p className="text-sm text-slate-800"><strong className="text-brand-700">Recommendation:</strong> {text}</p>
        </div>
      )
    } else if (line.match(/^\*\*.*?\*\*/)) {
      const text = line.replace(/\*\*(.*?)\*\*/g, '$1')
      elements.push(
        <h6 key={index} className="mb-1 mt-3 text-sm font-semibold text-slate-900">{text}</h6>
      )
    } else {
      elements.push(
        <p key={index} className="mb-1 text-sm leading-relaxed text-slate-700">{line}</p>
      )
    }
  })

  return elements
}

function AnalysisTab({ tab, analysis, loading }) {
  if (analysis?.error && !loading) {
    return <p className="rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-700">Analysis failed: {analysis.error}</p>
  }

  if (loading || !analysis) {
    return (
      <div className="space-y-3">
        {[...Array(3)].map((_, i) => (
          <div key={i} className="animate-pulse">
            <div className="mb-2 h-3 w-3/4 rounded bg-slate-200"></div>
            <div className="h-3 w-1/2 rounded bg-slate-200"></div>
          </div>
        ))}
      </div>
    )
  }

  const { text, charts } = parseAnalysisContent(analysis.insight)

  return (
    <div className="space-y-4">
      <div className="flex items-start gap-3">
        <MessageCircle className={`mt-0.5 h-4 w-4 shrink-0 ${tab.accent}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <h4 className="mb-2 text-sm font-semibold text-slate-900">{tab.heading}</h4>
          <div className="max-w-none">
            {formatTextContent(text)}
          </div>
        </div>
      </div>

      {charts.length > 0 && (
        <div className="space-y-3">
          <h5 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
            <BarChart3 className="h-3.5 w-3.5" aria-hidden="true" />
            Visual analysis
          </h5>
          {charts.map((chartData, index) => (
            <ChartRenderer key={index} chart={chartData} />
          ))}
        </div>
      )}
    </div>
  )
}
