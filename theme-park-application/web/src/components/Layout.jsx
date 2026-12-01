import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import {
  MonitorDot,
  LayoutDashboard,
  Users,
  Bot,
  Settings,
  Menu,
  Wifi,
  WifiOff,
  Ship,
  Siren,
  HeartPulse,
  ShieldAlert,
  Wrench,
  Footprints,
  BookOpen,
  Truck,
  UserRound,
} from 'lucide-react'
import { useWebSocket } from '../contexts/WebSocketContext'
import { useOpsOverview } from '../hooks/useOpsOverview'
import { useCommandCenter } from './domain/DomainShell'
import { useIncidents } from './incidents/useIncidents'
import { useOperator } from './agents/useHarness'
import { StatusDot, STATUS_STYLES } from './ops/ui'
import BrandMark from './BrandMark'

/**
 * Application shell: the Operations 360 navigation, by operating domain, with
 * the park's overall status, the operator's name and the live feed in the top
 * bar. White Cloudera look; the accent is Cloudera Orange (`brand-*`).
 */

const navigation = [
  {
    group: 'Command',
    items: [
      { name: 'Command Center', href: '/', icon: MonitorDot },
      { name: 'Incidents', href: '/incidents', icon: Siren, badge: 'incidents' },
    ],
  },
  {
    group: 'Operations',
    items: [
      { name: 'Safety', href: '/safety', icon: HeartPulse, domain: 'safety' },
      { name: 'Security', href: '/security', icon: ShieldAlert, domain: 'security' },
      { name: 'Maintenance', href: '/maintenance', icon: Wrench, domain: 'maintenance' },
      { name: 'Guest Flow', href: '/guest-flow', icon: Footprints, domain: 'guestFlow' },
    ],
  },
  {
    group: 'Response',
    items: [
      { name: 'Playbooks', href: '/playbooks', icon: BookOpen },
      { name: 'Agents', href: '/agents', icon: Bot, badge: 'approvals' },
    ],
  },
  {
    group: 'Business',
    items: [
      { name: 'Commercial', href: '/business/commercial', icon: LayoutDashboard },
      { name: 'Guests', href: '/business/guests', icon: Users },
      { name: 'Sourcing', href: '/business/sourcing', icon: Truck },
      { name: 'Port Operations', href: '/business/port', icon: Ship },
    ],
  },
  {
    group: 'System',
    items: [
      { name: 'Settings', href: '/settings', icon: Settings },
    ],
  },
]

const allItems = navigation.flatMap((g) => g.items)

export default function Layout({ children }) {
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const location = useLocation()
  const { isConnected, polling, connectionStatus } = useWebSocket()
  const current = allItems.find((i) => i.href === location.pathname)

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      {/* Mobile sidebar overlay */}
      {sidebarOpen && (
        <div className="fixed inset-0 z-50 lg:hidden">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setSidebarOpen(false)} />
          <div className="fixed left-0 top-0 h-full w-60 bg-white shadow-xl">
            <SidebarContent
              location={location}
              onNavigate={() => setSidebarOpen(false)}
              isConnected={isConnected}
              polling={polling}
              connectionStatus={connectionStatus}
            />
          </div>
        </div>
      )}

      {/* Desktop sidebar */}
      <div className="hidden lg:fixed lg:inset-y-0 lg:z-50 lg:flex lg:w-60 lg:flex-col">
        <div className="flex grow flex-col overflow-y-auto border-r border-slate-200 bg-white px-4">
          <SidebarContent location={location} isConnected={isConnected} polling={polling} connectionStatus={connectionStatus} />
        </div>
      </div>

      {/* Main content */}
      <div className="lg:pl-60">
        {/* Top bar */}
        <div className="sticky top-0 z-40 flex h-14 shrink-0 items-center gap-x-4 border-b border-slate-200 bg-white/95 px-4 backdrop-blur sm:px-6 lg:px-8">
          <button
            type="button"
            className="-m-2.5 p-2.5 text-slate-700 lg:hidden"
            onClick={() => setSidebarOpen(true)}
            aria-label="Open navigation"
          >
            <Menu className="h-6 w-6" />
          </button>

          <h1 className="text-sm font-semibold uppercase tracking-wider text-slate-800">
            {current?.name || 'Operations 360'}
          </h1>

          <div className="flex flex-1 items-center justify-end gap-x-5">
            <OperatorName />
            <OpsStatus />
            <UtcClock />
            <ConnectionStatus isConnected={isConnected} polling={polling} />
          </div>
        </div>

        {/* Page content */}
        <main className="py-4">
          <div className="px-4 sm:px-6 lg:px-8">
            {children}
          </div>
        </main>
      </div>
    </div>
  )
}

function SidebarContent({ location, onNavigate, isConnected, polling, connectionStatus }) {
  // Shared queries, so the badges cost no extra requests.
  const { data } = useOpsOverview({ refetchInterval: 60000 })
  const pendingApprovals = data?.agents?.data?.pendingApprovals || 0
  const cc = useCommandCenter({ refetchInterval: 60000 })
  const incidents = useIncidents({ status: 'active', limit: 1, refetchInterval: 30000 })
  const unacknowledged = incidents.data?.metrics?.total?.unacknowledged || 0
  const badges = { approvals: pendingApprovals, incidents: unacknowledged }
  return (
    <>
      {/* Logo */}
      <div className="flex h-14 shrink-0 items-center">
        <div className="flex items-center gap-3">
          <BrandMark className="h-8 w-8 shrink-0" />
          <div>
            <p className="text-sm font-bold text-slate-900">Theme Park</p>
            <p className="text-[11px] uppercase tracking-wider text-slate-500">Operations 360</p>
          </div>
        </div>
      </div>

      {/* Navigation */}
      <nav className="mt-2 flex flex-1 flex-col">
        <ul role="list" className="flex flex-1 flex-col gap-y-4">
          {navigation.map((group) => (
            <li key={group.group}>
              <p className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">{group.group}</p>
              <ul role="list" className="space-y-0.5">
                {group.items.map((item) => {
                  const isActive = location.pathname === item.href
                  return (
                    <li key={item.name}>
                      <Link
                        to={item.href}
                        onClick={onNavigate}
                        aria-current={isActive ? 'page' : undefined}
                        className={`flex items-center rounded-md px-2 py-1.5 text-sm font-medium transition-colors ${isActive
                          ? 'bg-brand-500/15 text-brand-700 shadow-[inset_2px_0_0_0_#ff540c]'
                          : 'text-slate-600 hover:bg-slate-200 hover:text-slate-900'}`}
                      >
                        <item.icon className="mr-3 h-4 w-4" aria-hidden="true" />
                        {item.name}
                        {item.domain && cc.data?.domains?.[item.domain] && cc.data.domains[item.domain].status !== 'ok' && (
                          <span className="ml-auto" title={cc.data.domains[item.domain].reason}>
                            <StatusDot status={cc.data.domains[item.domain].status} />
                          </span>
                        )}
                        {item.badge && badges[item.badge] > 0 && (
                          <span
                            className="ml-auto rounded bg-brand-500 px-1.5 py-0.5 font-mono text-[10px] font-semibold leading-none text-white"
                            title={item.badge === 'incidents'
                              ? `${badges.incidents} incident${badges.incidents > 1 ? 's' : ''} not acknowledged`
                              : `${badges.approvals} action${badges.approvals > 1 ? 's' : ''} awaiting approval`}
                          >
                            {badges[item.badge]}
                          </span>
                        )}
                      </Link>
                    </li>
                  )
                })}
              </ul>
            </li>
          ))}

          {/* Connection status */}
          <li className="mt-auto">
            <div className="border-t border-slate-200 px-2 py-3">
              <div className="flex items-center gap-3">
                <div className={`h-2 w-2 rounded-full ${isConnected || polling ? 'bg-success-500' : 'bg-slate-400'}`} />
                <div className="min-w-0">
                  <p className="text-xs font-medium text-slate-800">
                    Generator feed {isConnected ? 'connected' : polling ? 'polling' : 'disconnected'}
                  </p>
                  <p className="truncate text-[11px] text-slate-500">
                    {polling && !isConnected ? 'Live socket unavailable; refreshing every 10s' : connectionStatus || 'Data Generator'}
                  </p>
                </div>
              </div>
            </div>
          </li>
        </ul>
      </nav>
    </>
  )
}

/** The park's overall status, on every page: the worst domain light. */
function OpsStatus() {
  const { data, error } = useCommandCenter({ refetchInterval: 60000 })
  const status = data?.overall || (error ? 'crit' : 'off')
  const s = STATUS_STYLES[status]
  const problems = data ? Object.values(data.domains).filter((d) => d.status === 'crit' || d.status === 'warn') : []
  return (
    <Link
      to="/"
      className={`hidden items-center gap-2 rounded border px-2 py-1 font-mono text-[11px] sm:flex ${s.ring} ${s.text} hover:bg-slate-200`}
      title={problems.map((d) => `${d.label}: ${d.reason}`).join('\n') || (error ? error.message : 'all domains normal')}
    >
      <StatusDot status={status} pulse />
      PARK {s.label}
      {problems.length > 0 && <span className="text-slate-600">· {problems.length}</span>}
    </Link>
  )
}

/** Who is on shift at this console: sent with every incident change. */
function OperatorName() {
  const [operator, setOperator] = useOperator()
  const [draft, setDraft] = useState(operator)
  useEffect(() => { setDraft(operator) }, [operator])
  return (
    <label className="hidden items-center gap-1.5 rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 md:flex" title="Your name, recorded on incidents and approvals">
      <UserRound className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
      <span className="sr-only">Operator name</span>
      <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={() => setOperator(draft.trim())}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
        placeholder="Your name" maxLength={40} className="w-28 border-0 bg-transparent p-0 text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-0" />
    </label>
  )
}

function UtcClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000)
    return () => clearInterval(t)
  }, [])
  return (
    <span className="hidden font-mono text-xs tabular-nums text-slate-600 md:inline">
      {now.toISOString().slice(11, 19)} UTC
    </span>
  )
}

function ConnectionStatus({ isConnected, polling }) {
  if (!isConnected && polling) {
    return (
      <div className="flex items-center gap-2" title="The live feed is unavailable; the park state is refreshed every 10 seconds">
        <div className="h-2 w-2 rounded-full bg-success-500" />
        <Wifi className="h-4 w-4 text-success-500" />
        <span className="text-xs font-medium text-success-500">Live</span>
        <span className="text-xs text-slate-500">polling</span>
      </div>
    )
  }
  return isConnected ? (
    <div className="flex items-center gap-2">
      <div className="live-indicator h-2 w-2 rounded-full bg-success-500" />
      <Wifi className="h-4 w-4 text-success-500" />
      <span className="text-xs font-medium text-success-500">Live</span>
    </div>
  ) : (
    <div className="flex items-center gap-2">
      <WifiOff className="h-4 w-4 text-slate-500" />
      <span className="text-xs text-slate-500">Offline</span>
    </div>
  )
}
