import { useState, useMemo, useEffect, useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Search,
  User,
  MapPin,
  Clock,
  Heart,
  MessageSquare,
  Share2,
  TrendingUp,
  Calendar,
  Phone,
  Mail,
  Loader2,
  Ticket,
  Utensils,
  ShoppingBag,
  Star,
  BadgeCheck,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  ExternalLink,
  X,
} from 'lucide-react'
import { format } from 'date-fns'
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts'
import { useSettings } from '../contexts/SettingsContext'
import { useWebSocket } from '../contexts/WebSocketContext'
import { apiGet } from '../services/api'
import { Panel, KpiTile, StatusDot, fmt } from '../components/ops/ui'

// Loyalty tiers in the data are Silver, Gold, Platinum and Diamond; most
// customers have none.
const isVipTier = (tier) => !!tier

const TIER_STYLES = {
  Diamond: 'border-sky-400/40 bg-sky-400/10 text-sky-800',
  Platinum: 'border-slate-600/40 bg-slate-600/10 text-slate-800',
  Gold: 'border-amber-400/40 bg-amber-400/10 text-amber-800',
  Silver: 'border-slate-500/40 bg-slate-500/10 text-slate-700',
}

// Recharts on the dark canvas.
const CHART = {
  grid: '#e4e4e7',
  tick: { fill: '#52525b', fontSize: 11 },
  tooltip: {
    contentStyle: { background: '#ffffff', border: '1px solid #e4e4e7', color: '#18181b', borderRadius: 6, fontSize: 12 },
    labelStyle: { color: '#52525b' },
    itemStyle: { color: '#18181b' },
    cursor: { stroke: '#d1d1d6', fill: 'rgba(0,0,0,0.04)' },
  },
}

const PAGE_SIZE = 50

/** /api/customers row → the fields the list renders. */
function toListCustomer(c) {
  return {
    id: c.userId,
    name: [c.firstName, c.lastName].filter(Boolean).join(' ') || c.userId,
    email: c.email || '',
    tier: c.loyaltyTier,
    visitorType: c.visitorType,
    isInPark: !!c.isActive,
    isFirstVisit: c.visitorType === 'first_timer',
    lifetimeValue: c.lifetimeValue || 0,
    visits: c.visitCount || 0,
    lastVisit: c.lastVisit || null,
  }
}

const PURCHASE_LABELS = { food: 'Dining', beverage: 'Drinks', merchandise: 'Shopping' }

/**
 * /api/customers/:userId → the fields the detail tabs render. Activity,
 * sentiment and trends are derived from the visits, purchases and posts the
 * endpoint returns.
 */
function toDetail(d) {
  const info = d.personalInfo || {}
  const profile = d.visitorProfile || {}
  const metrics = d.metrics || {}
  const posts = d.socialPosts || []
  const purchases = d.purchases || []
  const visits = d.visits || []

  const sentimentCounts = posts.reduce((acc, p) => {
    acc[p.sentiment] = (acc[p.sentiment] || 0) + 1
    return acc
  }, {})
  const pct = (n) => (posts.length ? Math.round(((n || 0) / posts.length) * 100) : 0)

  const recentActivities = [
    ...visits.map((v) => ({
      type: 'visit',
      name: `Visit via ${v.entry_gate || 'gate'}`,
      timestamp: v.visit_date,
      description: [v.ticket_type, v.entry_time && v.exit_time ? `${v.entry_time.slice(0, 5)}–${v.exit_time.slice(0, 5)}` : null].filter(Boolean).join(' · '),
      duration: v.duration,
    })),
    ...purchases.map((p) => ({
      type: p.purchase_type,
      name: p.location || PURCHASE_LABELS[p.purchase_type] || 'Purchase',
      timestamp: p.ts,
      amount: Number(p.amount || 0),
      description: `${PURCHASE_LABELS[p.purchase_type] || p.purchase_type}${p.payment_method ? ` · ${p.payment_method.replace(/_/g, ' ')}` : ''}`,
    })),
  ]
    .filter((a) => a.timestamp)
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .slice(0, 15)

  const spendByDay = purchases.reduce((acc, p) => {
    const day = String(p.ts).slice(0, 10)
    acc[day] = (acc[day] || 0) + Number(p.amount || 0)
    return acc
  }, {})
  const visitsByMonth = visits.reduce((acc, v) => {
    const month = String(v.visit_date).slice(0, 7)
    acc[month] = (acc[month] || 0) + 1
    return acc
  }, {})

  return {
    name: info.fullName,
    email: info.email,
    phone: info.phone,
    dateOfBirth: info.dateOfBirth,
    age: info.age,
    address: info.address,
    memberSince: info.memberSince,
    interests: profile.interests || [],
    favoriteAttractions: profile.favoriteAttractions || [],
    spendingTier: profile.spendingTier,
    socialNetworks: d.socialNetworks || [],
    followers: (d.socialNetworks || []).reduce((sum, n) => sum + (n.followers || 0), 0),
    socialPosts: posts,
    avgEngagement: posts.length
      ? Math.round(posts.reduce((sum, p) => sum + (p.likes || 0) + (p.shares || 0), 0) / posts.length)
      : 0,
    sentiment: { positive: pct(sentimentCounts.positive), neutral: pct(sentimentCounts.neutral), negative: pct(sentimentCounts.negative) },
    favoriteArea: d.favouriteAreas?.[0]?.area,
    visitCount: metrics.visitCount,
    avgVisitMinutes: metrics.avgVisitMinutes,
    ltv: metrics.lifetimeValue,
    avgSpendPerVisit: metrics.avgSpendPerVisit,
    churnRisk: metrics.churnRisk ? Math.round(metrics.churnRisk.score * 100) : null,
    churnBand: metrics.churnRisk?.band,
    npsCategory: metrics.npsCategory,
    recentActivities,
    spendingTrend: Object.entries(spendByDay).sort().map(([date, amount]) => ({ date: date.slice(5), amount: Math.round(amount * 100) / 100 })),
    visitTrend: Object.entries(visitsByMonth).sort().map(([month, count]) => ({ month, visits: count })),
  }
}

// Generated posts carry emoji; the console renders text only.
const stripPictographs = (text) => String(text || '').replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu, '').replace(/\s{2,}/g, ' ').trim()

const safeDate = (v, pattern) => {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : format(d, pattern)
}

export default function CustomerInsights() {
  const { settings } = useSettings()
  const { isConnected } = useWebSocket()
  const [selectedCustomer, setSelectedCustomer] = useState(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [filterType, setFilterType] = useState('all')
  const [sort, setSort] = useState({ key: 'lifetimeValue', dir: 'desc' })
  const [page, setPage] = useState(0)
  const detailRef = useRef(null)

  const { data: customers = [], isLoading: customersLoading, error: customersError } = useQuery({
    queryKey: ['customers'],
    queryFn: async ({ signal }) => {
      // The list is filtered and searched client-side, so load every page.
      const allCustomers = []
      const pageSize = 500 // Max allowed by API
      for (let page = 1; page <= 20; page++) {
        const data = await apiGet(settings, `/api/customers?page=${page}&pageSize=${pageSize}`, { signal })
        const results = data.customers || []
        allCustomers.push(...results)
        if (results.length < pageSize || allCustomers.length >= (data.total || 0)) break
      }
      return allCustomers.map(toListCustomer)
    },
    refetchInterval: isConnected ? false : 30000 // Disable when WebSocket connected
  })

  const { data: customerDetail, isLoading: detailLoading, error: detailError } = useQuery({
    queryKey: ['customer', selectedCustomer?.id],
    queryFn: async ({ signal }) => toDetail(await apiGet(settings, `/api/customers/${encodeURIComponent(selectedCustomer.id)}`, { signal })),
    enabled: !!selectedCustomer
  })

  const counts = useMemo(() => {
    const list = Array.isArray(customers) ? customers : []
    return {
      all: list.length,
      active: list.filter((c) => c.isInPark).length,
      vip: list.filter((c) => isVipTier(c.tier)).length,
      new: list.filter((c) => c.isFirstVisit).length,
      avgLtv: list.length ? list.reduce((s, c) => s + c.lifetimeValue, 0) / list.length : null,
    }
  }, [customers])

  const filteredCustomers = useMemo(() => {
    if (!Array.isArray(customers)) return []
    const q = searchQuery.trim().toLowerCase()

    const rows = customers.filter(customer => {
      const { id, name, email, isInPark, tier, isFirstVisit } = customer

      const matchesSearch = !q ||
        name.toLowerCase().includes(q) ||
        email.toLowerCase().includes(q) ||
        id.toLowerCase().includes(q)

      const matchesFilter = filterType === 'all' ||
        (filterType === 'active' && isInPark) ||
        (filterType === 'vip' && isVipTier(tier)) ||
        (filterType === 'new' && isFirstVisit)

      return matchesSearch && matchesFilter
    })

    const dir = sort.dir === 'asc' ? 1 : -1
    return rows.sort((a, b) => {
      const av = a[sort.key]
      const bv = b[sort.key]
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
      if (typeof av === 'number') return (av - bv) * dir
      return String(av).localeCompare(String(bv)) * dir
    })
  }, [customers, searchQuery, filterType, sort])

  // Back to the first page whenever the result set changes shape.
  useEffect(() => { setPage(0) }, [searchQuery, filterType, sort])

  const selectCustomer = (c) => {
    setSelectedCustomer(c)
    // On narrow screens the detail panel sits below the table.
    if (window.matchMedia('(max-width: 1279px)').matches) {
      requestAnimationFrame(() => detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
    }
  }

  return (
    <div className="space-y-3 text-slate-800">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold tracking-tight text-slate-950">Customer Insights</h1>
          <span className="rounded border border-slate-300 px-2 py-0.5 font-mono text-[11px] text-slate-600">
            {fmt.num(counts.all)} profiles
          </span>
        </div>
        <p className="font-mono text-[11px] text-slate-600">
          {isConnected ? 'live feed' : 'polling 30s'} · warehouse profiles, visits, purchases, posts
        </p>
      </div>

      {/* KPI tiles */}
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-5">
        <KpiTile label="Customers" value={fmt.num(counts.all)} sub="loaded from warehouse" />
        <KpiTile label="In park now" value={fmt.num(counts.active)} sub={counts.all ? `${fmt.pct((counts.active / counts.all) * 100)} of profiles` : '—'}
          status={counts.active ? 'ok' : null} />
        <KpiTile label="Loyalty members" value={fmt.num(counts.vip)} sub="Silver · Gold · Platinum · Diamond" />
        <KpiTile label="First visit" value={fmt.num(counts.new)} sub="first-timer visitor type" />
        <KpiTile label="Avg lifetime value" value={fmt.money(counts.avgLtv)} sub="spend across all visits" />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-5">
        <div className="min-w-0 xl:col-span-3">
          <CustomerTable
            customers={filteredCustomers}
            counts={counts}
            loading={customersLoading}
            error={customersError}
            selectedCustomer={selectedCustomer}
            onSelectCustomer={selectCustomer}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            filterType={filterType}
            onFilterChange={setFilterType}
            sort={sort}
            onSortChange={setSort}
            page={page}
            onPageChange={setPage}
          />
        </div>

        <div ref={detailRef} className="min-w-0 scroll-mt-20 xl:col-span-2">
          <div className="xl:sticky xl:top-20">
            {selectedCustomer ? (
              <CustomerDetail
                key={selectedCustomer.id}
                customer={selectedCustomer}
                detail={customerDetail}
                loading={detailLoading}
                error={detailError}
                onClose={() => setSelectedCustomer(null)}
              />
            ) : (
              <CustomerPlaceholder />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

const COLUMNS = [
  { key: 'name', label: 'Customer' },
  { key: 'tier', label: 'Tier', className: 'hidden w-28 sm:table-cell' },
  { key: 'visitorType', label: 'Type', className: 'hidden w-28 lg:table-cell' },
  { key: 'visits', label: 'Visits', align: 'right', className: 'w-16' },
  { key: 'lifetimeValue', label: 'LTV', align: 'right', className: 'w-20' },
  { key: 'lastVisit', label: 'Last visit', align: 'right', className: 'hidden w-24 md:table-cell' },
]

function CustomerTable({
  customers,
  counts,
  loading,
  error,
  selectedCustomer,
  onSelectCustomer,
  searchQuery,
  onSearchChange,
  filterType,
  onFilterChange,
  sort,
  onSortChange,
  page,
  onPageChange,
}) {
  const filterOptions = [
    { value: 'all', label: 'All', count: counts.all },
    { value: 'active', label: 'In park', count: counts.active, isLive: true },
    { value: 'vip', label: 'Loyalty', count: counts.vip },
    { value: 'new', label: 'First visit', count: counts.new },
  ]

  const pages = Math.max(1, Math.ceil(customers.length / PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const rows = customers.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)

  const toggleSort = (key) => {
    onSortChange((s) => (s.key === key
      ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'name' || key === 'tier' || key === 'visitorType' ? 'asc' : 'desc' }))
  }

  return (
    <Panel
      title={`Customers · ${fmt.num(customers.length)}`}
      bodyClassName=""
      right={
        <span className="font-mono text-[11px] text-slate-500">
          {customers.length ? `${fmt.num(current * PAGE_SIZE + 1)}–${fmt.num(Math.min((current + 1) * PAGE_SIZE, customers.length))}` : '0'}
        </span>
      }
    >
      {/* Toolbar */}
      <div className="flex flex-col gap-2 border-b border-slate-200 p-2.5 sm:flex-row sm:items-center">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" aria-hidden="true" />
          <input
            type="search"
            placeholder="Search name, email or user ID"
            value={searchQuery}
            onChange={(e) => onSearchChange(e.target.value)}
            className="input-field py-1.5 pl-8"
            aria-label="Search customers"
          />
        </div>
        <div className="flex shrink-0 overflow-x-auto rounded-md border border-slate-200 bg-slate-50/60 p-0.5" role="tablist" aria-label="Filter customers">
          {filterOptions.map((option) => {
            const active = filterType === option.value
            return (
              <button
                key={option.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onFilterChange(option.value)}
                className={`flex shrink-0 items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${
                  active ? 'bg-brand-500/15 text-brand-700' : 'text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                }`}
              >
                {option.isLive && <StatusDot status={option.count ? 'ok' : 'off'} />}
                {option.label}
                <span className={`font-mono text-[10px] ${active ? 'text-brand-800' : 'text-slate-500'}`}>{fmt.num(option.count)}</span>
              </button>
            )
          })}
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center gap-2 py-16 font-mono text-sm text-slate-600">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading customers…
        </div>
      ) : error ? (
        <p className="m-3 rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">
          Customers unavailable: {error.message}
        </p>
      ) : customers.length === 0 ? (
        <div className="py-16 text-center text-sm text-slate-500">
          <User className="mx-auto mb-2 h-6 w-6" aria-hidden="true" />
          No customers match
        </div>
      ) : (
        <div className="overflow-x-auto scrollbar-thin xl:max-h-[calc(100vh-22rem)] xl:min-h-[20rem] xl:overflow-y-auto">
          <table className="w-full text-xs">
            <thead className="sticky top-0 z-10 bg-slate-50">
              <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
                {COLUMNS.map((col) => {
                  const active = sort.key === col.key
                  const Icon = sort.dir === 'asc' ? ChevronUp : ChevronDown
                  return (
                    <th key={col.key} className={`border-b border-slate-200 px-3 py-1.5 font-medium ${col.align === 'right' ? 'text-right' : ''} ${col.className || ''}`}
                      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                      <button type="button" onClick={() => toggleSort(col.key)}
                        className={`inline-flex items-center gap-0.5 uppercase tracking-wider hover:text-slate-800 ${active ? 'text-slate-800' : ''}`}>
                        {col.label}
                        <Icon className={`h-3 w-3 ${active ? 'opacity-100' : 'opacity-0'}`} aria-hidden="true" />
                      </button>
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {rows.map((customer) => {
                const selected = selectedCustomer?.id === customer.id
                return (
                  <tr
                    key={customer.id}
                    onClick={() => onSelectCustomer(customer)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelectCustomer(customer) } }}
                    tabIndex={0}
                    aria-selected={selected}
                    className={`cursor-pointer outline-none transition-colors focus-visible:bg-slate-200/70 ${
                      selected ? 'bg-brand-500/10 shadow-[inset_2px_0_0_#ff540c]' : 'hover:bg-slate-200/50'
                    }`}
                  >
                    <td className="max-w-0 px-3 py-1">
                      <div className="flex items-center gap-2">
                        <StatusDot status={customer.isInPark ? 'ok' : 'off'} />
                        <div className="min-w-0">
                          <p className={`truncate text-[13px] leading-tight ${selected ? 'text-brand-800' : 'text-slate-900'}`}>{customer.name}</p>
                          <p className="truncate text-[11px] leading-tight text-slate-500">{customer.email || customer.id}</p>
                        </div>
                      </div>
                    </td>
                    <td className="hidden px-3 py-1.5 sm:table-cell"><TierBadge tier={customer.tier} /></td>
                    <td className="hidden px-3 py-1.5 capitalize text-slate-600 lg:table-cell">{fmt.label(customer.visitorType) || '—'}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums">{fmt.num(customer.visits)}</td>
                    <td className="px-3 py-1.5 text-right font-mono tabular-nums text-slate-900">{fmt.money(customer.lifetimeValue)}</td>
                    <td className="hidden px-3 py-1.5 text-right font-mono text-slate-600 md:table-cell">{safeDate(customer.lastVisit, 'MMM dd')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {pages > 1 && !loading && (
        <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-3 py-1.5 font-mono text-[11px] text-slate-600">
          <span>page {current + 1} / {pages}</span>
          <div className="flex gap-1">
            <button type="button" onClick={() => onPageChange(current - 1)} disabled={current === 0}
              className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200 disabled:opacity-40" aria-label="Previous page">
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button type="button" onClick={() => onPageChange(current + 1)} disabled={current >= pages - 1}
              className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200 disabled:opacity-40" aria-label="Next page">
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}
    </Panel>
  )
}

function TierBadge({ tier }) {
  if (!isVipTier(tier)) return <span className="text-slate-400">—</span>
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${TIER_STYLES[tier] || TIER_STYLES.Silver}`}>
      <Star className="h-2.5 w-2.5" aria-hidden="true" />{tier}
    </span>
  )
}

function CustomerStatusBadge({ customer }) {
  const { isInPark, tier, isFirstVisit } = customer
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {isInPark && (
        <span className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700">
          <span className="relative inline-flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
          IN PARK
        </span>
      )}
      <TierBadge tier={tier} />
      {isFirstVisit && (
        <span className="rounded border border-secondary-400/40 bg-secondary-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-secondary-800">
          FIRST VISIT
        </span>
      )}
    </div>
  )
}

const CHURN_STATUS = { low: 'ok', medium: 'warn', high: 'crit' }

function CustomerDetail({ customer, detail, loading, error, onClose }) {
  const [activeTab, setActiveTab] = useState('overview')

  const tabs = [
    { id: 'overview', name: 'Overview', icon: User },
    { id: 'activity', name: 'Activity', icon: MapPin },
    { id: 'social', name: 'Social', icon: MessageSquare },
    { id: 'analytics', name: 'Analytics', icon: TrendingUp }
  ]

  const name = detail?.name || customer.name
  const churnStatus = CHURN_STATUS[detail?.churnBand] || null

  return (
    <section className="min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm">
      {/* Customer header */}
      <header className="flex items-start gap-3 border-b border-slate-200 p-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-brand-500/30 bg-brand-500/15 text-base font-semibold text-brand-700">
          {name.charAt(0).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold text-slate-950">{name}</h2>
          <p className="truncate text-xs text-slate-600">
            <span className="font-mono text-slate-500">{customer.id}</span> · {detail?.email || customer.email}
          </p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <CustomerStatusBadge customer={customer} />
            <span className="text-[11px] text-slate-500">
              {detail?.memberSince ? `Member since ${safeDate(detail.memberSince, 'MMM yyyy')}` : 'Not a member'}
            </span>
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-mono text-xl font-semibold tabular-nums text-slate-950">{fmt.money(detail?.ltv ?? customer.lifetimeValue)}</p>
          <p className="text-[10px] uppercase tracking-wider text-slate-500">Lifetime value</p>
        </div>
        <button type="button" onClick={onClose} className="-mr-1 -mt-1 shrink-0 rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-slate-800" aria-label="Close customer">
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* Headline metrics */}
      <div className="grid grid-cols-2 divide-slate-200 border-b border-slate-200 sm:grid-cols-4 sm:divide-x">
        <Metric label="Visits" value={fmt.num(detail?.visitCount ?? customer.visits)} />
        <Metric label="Avg visit" value={detail?.avgVisitMinutes ? `${fmt.dec(detail.avgVisitMinutes / 60)}h` : '—'} />
        <Metric label="Spend / visit" value={detail?.avgSpendPerVisit != null ? `$${fmt.dec(detail.avgSpendPerVisit)}` : '—'} />
        <Metric label="Churn risk" value={detail?.churnRisk != null ? `${detail.churnRisk}%` : '—'}
          sub={detail?.churnBand} status={churnStatus} />
      </div>

      {/* Tabs */}
      <div className="flex gap-1 overflow-x-auto border-b border-slate-200 px-2" role="tablist">
        {tabs.map(tab => {
          const active = activeTab === tab.id
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setActiveTab(tab.id)}
              className={`-mb-px flex shrink-0 items-center gap-1.5 border-b-2 px-2.5 py-2 text-xs font-medium transition-colors ${
                active ? 'border-brand-500 text-brand-700' : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <tab.icon className="h-3.5 w-3.5" aria-hidden="true" />
              {tab.name}
            </button>
          )
        })}
      </div>

      {/* Tab content */}
      <div className="p-3">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 font-mono text-sm text-slate-600">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading profile…
          </div>
        ) : error ? (
          <p className="rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">Profile unavailable: {error.message}</p>
        ) : (
          <>
            {activeTab === 'overview' && <OverviewTab customer={customer} detail={detail} />}
            {activeTab === 'activity' && <ActivityTab customer={customer} detail={detail} />}
            {activeTab === 'social' && <SocialTab detail={detail} />}
            {activeTab === 'analytics' && <AnalyticsTab detail={detail} />}
          </>
        )}
      </div>
    </section>
  )
}

function Metric({ label, value, sub = null, status = null }) {
  return (
    <div className="px-3 py-2">
      <p className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-slate-500">
        {label}{status && <StatusDot status={status} />}
      </p>
      <p className="font-mono text-base font-semibold tabular-nums text-slate-900">
        {value}{sub && <span className="ml-1.5 text-[11px] font-normal capitalize text-slate-500">{sub}</span>}
      </p>
    </div>
  )
}

function SectionTitle({ children, right = null }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-2">
      <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-600">{children}</h3>
      {right}
    </div>
  )
}

function Chip({ children }) {
  return <span className="rounded border border-slate-300 bg-slate-200/60 px-1.5 py-0.5 text-[11px] text-slate-700">{children}</span>
}

function DefRow({ icon: Icon, children }) {
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
      <span className="min-w-0 break-words text-xs text-slate-700">{children}</span>
    </li>
  )
}

function SentimentBar({ sentiment }) {
  const s = sentiment || { positive: 0, neutral: 0, negative: 0 }
  const parts = [
    { key: 'positive', label: 'Positive', value: s.positive, bar: 'bg-emerald-500', text: 'text-emerald-700' },
    { key: 'neutral', label: 'Neutral', value: s.neutral, bar: 'bg-slate-500', text: 'text-slate-700' },
    { key: 'negative', label: 'Negative', value: s.negative, bar: 'bg-red-500', text: 'text-red-700' },
  ]
  const total = parts.reduce((n, p) => n + p.value, 0)
  return (
    <div>
      <div className="flex h-2 overflow-hidden rounded bg-slate-200">
        {total > 0 && parts.map((p) => <div key={p.key} className={p.bar} style={{ width: `${p.value}%` }} />)}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[11px]">
        {parts.map((p) => (
          <span key={p.key} className="flex items-center gap-1.5 text-slate-600">
            <span className={`h-2 w-2 rounded-sm ${p.bar}`} />{p.label}
            <span className={`font-mono ${p.text}`}>{p.value}%</span>
          </span>
        ))}
      </div>
    </div>
  )
}

function OverviewTab({ customer, detail }) {
  const activities = detail?.interests?.length ? detail.interests : detail?.favoriteAttractions?.slice(0, 3) || []
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-1 2xl:grid-cols-2">
        <div>
          <SectionTitle>Contact</SectionTitle>
          <ul className="divide-y divide-slate-200/70">
            <DefRow icon={Mail}>{detail?.email || customer.email || 'Not provided'}</DefRow>
            <DefRow icon={Phone}>{detail?.phone || 'Not provided'}</DefRow>
            <DefRow icon={Calendar}>
              {detail?.dateOfBirth ? `Born ${safeDate(detail.dateOfBirth, 'MMM dd, yyyy')} · age ${detail.age ?? '—'}` : 'Date of birth not provided'}
            </DefRow>
            <DefRow icon={MapPin}>
              {detail?.address
                ? `${detail.address.street}, ${detail.address.city}, ${detail.address.state} ${detail.address.zipCode}`
                : 'Address not provided'}
            </DefRow>
          </ul>
        </div>

        <div className="space-y-3">
          <div>
            <SectionTitle>Profile</SectionTitle>
            <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
              <dt className="text-slate-500">Tier</dt><dd className="text-slate-800">{customer.tier || 'None'}</dd>
              <dt className="text-slate-500">Favourite area</dt><dd className="truncate text-slate-800">{detail?.favoriteArea || '—'}</dd>
              <dt className="text-slate-500">Spending</dt><dd className="capitalize text-slate-800">{detail?.spendingTier || 'Not recorded'}</dd>
              <dt className="text-slate-500">NPS</dt><dd className="capitalize text-slate-800">{detail?.npsCategory || '—'}</dd>
            </dl>
          </div>
          <div>
            <SectionTitle>Favourite activities</SectionTitle>
            {activities.length ? (
              <div className="flex flex-wrap gap-1">{activities.map((a) => <Chip key={a}>{a}</Chip>)}</div>
            ) : <p className="text-xs text-slate-500">None recorded</p>}
          </div>
        </div>
      </div>

      <div>
        <SectionTitle>Social</SectionTitle>
        <div className="mb-3 grid grid-cols-3 gap-2">
          <MiniStat label="Posts" value={fmt.num((detail?.socialPosts || []).length)} />
          <MiniStat label="Avg engagement" value={fmt.num(detail?.avgEngagement || 0)} />
          <MiniStat label="Followers" value={fmt.num(detail?.followers || 0)} />
        </div>
        <SentimentBar sentiment={detail?.sentiment} />
      </div>
    </div>
  )
}

function MiniStat({ label, value }) {
  return (
    <div className="rounded-md border border-slate-200 bg-slate-50/40 px-2.5 py-2">
      <p className="truncate text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="font-mono text-sm font-semibold tabular-nums text-slate-900">{value}</p>
    </div>
  )
}

function ActivityTab({ customer, detail }) {
  const recentActivities = detail?.recentActivities || []

  return (
    <div className="space-y-3">
      {customer.isInPark && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800">
          <StatusDot status="ok" />
          Currently in park
          <span className="ml-auto font-mono text-[10px] font-semibold text-emerald-700">LIVE</span>
        </div>
      )}

      <SectionTitle right={<span className="font-mono text-[11px] text-slate-500">{recentActivities.length} latest</span>}>Recent activity</SectionTitle>
      {recentActivities.length === 0 ? (
        <div className="py-8 text-center text-xs text-slate-500">
          <Clock className="mx-auto mb-2 h-5 w-5" aria-hidden="true" />
          No recent activity
        </div>
      ) : (
        <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
          {recentActivities.map((activity, index) => {
            const Icon = activity.type === 'visit' ? Ticket
              : activity.type === 'food' || activity.type === 'beverage' ? Utensils
                : activity.type === 'merchandise' ? ShoppingBag : MapPin
            return (
              <li key={index} className="flex items-start gap-2.5 px-3 py-2">
                <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${activity.type === 'visit' ? 'text-secondary-700' : 'text-brand-600'}`} aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm text-slate-900">{activity.name}</p>
                  <p className="truncate text-[11px] text-slate-600">
                    {activity.description}
                    {activity.duration ? ` · ${fmt.num(activity.duration)} min` : ''}
                  </p>
                </div>
                <div className="shrink-0 text-right font-mono text-[11px]">
                  {activity.amount != null && <p className="text-slate-900">${activity.amount.toFixed(2)}</p>}
                  <p className="text-slate-500">{safeDate(activity.timestamp, 'MMM dd, HH:mm')}</p>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

const getPlatformUrl = (platform, username) => {
  switch (platform.toLowerCase()) {
    case 'twitter': return `https://twitter.com/${username}`
    case 'instagram': return `https://instagram.com/${username}`
    case 'tiktok': return `https://tiktok.com/@${username}`
    case 'facebook': return `https://facebook.com/${username}`
    case 'snapchat': return `https://snapchat.com/add/${username}`
    case 'pinterest': return `https://pinterest.com/${username}`
    default: return null
  }
}

const SENTIMENT_PILL = {
  positive: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
  negative: 'border-red-500/40 bg-red-500/10 text-red-700',
  neutral: 'border-slate-400 bg-slate-500/10 text-slate-700',
}

function SocialTab({ detail }) {
  const socialPosts = detail?.socialPosts || []
  const networks = detail?.socialNetworks || []

  return (
    <div className="space-y-4">
      <div>
        <SectionTitle>Accounts</SectionTitle>
        {networks.length === 0 ? (
          <p className="text-xs text-slate-500">No social media accounts found</p>
        ) : (
          <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
            {networks.map((social, index) => {
              const url = getPlatformUrl(social.platform, social.username)
              return (
                <li key={index} className="flex items-center gap-2.5 px-3 py-1.5 text-xs">
                  <span className="w-20 shrink-0 font-mono text-[11px] uppercase text-slate-500">{social.platform}</span>
                  <span className="flex min-w-0 flex-1 items-center gap-1 truncate text-slate-900">
                    @{social.username}
                    {social.verified && <BadgeCheck className="h-3.5 w-3.5 shrink-0 text-secondary-700" aria-label="verified" />}
                  </span>
                  <span className="hidden shrink-0 font-mono text-slate-600 sm:inline">{fmt.num(social.followers)} fol · {fmt.dec(social.engagementRate)}% eng</span>
                  {url && (
                    <a href={url} target="_blank" rel="noopener noreferrer" className="shrink-0 rounded p-1 text-slate-500 hover:bg-slate-200 hover:text-brand-700" aria-label={`Open ${social.platform} profile`}>
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>

      <div>
        <SectionTitle>Sentiment</SectionTitle>
        <div className="mb-3 grid grid-cols-3 gap-2">
          <MiniStat label="Posts" value={fmt.num(socialPosts.length)} />
          <MiniStat label="Avg engagement" value={fmt.num(detail?.avgEngagement || 0)} />
          <MiniStat label="Followers" value={fmt.num(detail?.followers || 0)} />
        </div>
        <SentimentBar sentiment={detail?.sentiment} />
      </div>

      <div>
        <SectionTitle>Recent posts</SectionTitle>
        {socialPosts.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500">
            <MessageSquare className="mx-auto mb-2 h-5 w-5" aria-hidden="true" />
            No social media posts found
          </div>
        ) : (
          <ul className="space-y-2">
            {socialPosts.slice(0, 3).map((post, index) => (
              <li key={index} className="rounded-md border border-slate-200 bg-slate-50/40 p-2.5">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] uppercase text-slate-500">{post.platform}</span>
                  <span className="font-mono text-[11px] text-slate-500">{safeDate(post.ts, 'MMM dd, yyyy')}</span>
                </div>
                <p className="text-xs leading-relaxed text-slate-800">{stripPictographs(post.content)}</p>
                <div className="mt-1.5 flex items-center gap-3 font-mono text-[11px] text-slate-600">
                  <span className="flex items-center gap-1"><Heart className="h-3 w-3" aria-hidden="true" />{fmt.num(post.likes || 0)}</span>
                  <span className="flex items-center gap-1"><Share2 className="h-3 w-3" aria-hidden="true" />{fmt.num(post.shares || 0)}</span>
                  <span className={`ml-auto rounded border px-1.5 py-0.5 text-[10px] uppercase ${SENTIMENT_PILL[post.sentiment] || SENTIMENT_PILL.neutral}`}>
                    {post.sentiment}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

function AnalyticsTab({ detail }) {
  const spendingData = Array.isArray(detail?.spendingTrend) ? detail.spendingTrend : []
  const visitData = Array.isArray(detail?.visitTrend) ? detail.visitTrend : []

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2">
        <MiniStat label="Lifetime value" value={fmt.money(detail?.ltv || 0)} />
        <MiniStat label="NPS category" value={<span className="capitalize">{detail?.npsCategory || '—'}</span>} />
        <MiniStat label={`Churn risk (${detail?.churnBand || 'unknown'})`} value={`${detail?.churnRisk ?? 0}%`} />
        <MiniStat label="Avg spend / visit" value={detail?.avgSpendPerVisit != null ? `$${fmt.dec(detail.avgSpendPerVisit)}` : '—'} />
      </div>

      <div>
        <SectionTitle>Spend by day</SectionTitle>
        <div className="h-48">
          {spendingData.length === 0 ? (
            <EmptyChart>No spending data available</EmptyChart>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={spendingData} margin={{ top: 4, right: 8, bottom: 0, left: -12 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={CHART.grid} vertical={false} />
                <XAxis dataKey="date" tick={CHART.tick} stroke={CHART.grid} tickLine={false} />
                <YAxis tick={CHART.tick} stroke={CHART.grid} tickLine={false} axisLine={false} tickFormatter={(v) => `$${v}`} />
                <Tooltip {...CHART.tooltip} formatter={(v) => [`$${Number(v).toFixed(2)}`, 'Spend']} />
                <Line type="monotone" dataKey="amount" stroke="#ff540c" strokeWidth={2} dot={{ r: 2.5, fill: '#ff540c', strokeWidth: 0 }} activeDot={{ r: 4 }} />
              </LineChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>

      <div>
        <SectionTitle>Visits by month</SectionTitle>
        <div className="h-48">
          {visitData.length === 0 ? (
            <EmptyChart>No visit data available</EmptyChart>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={visitData} margin={{ top: 4, right: 8, bottom: 0, left: -20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={CHART.grid} vertical={false} />
                <XAxis dataKey="month" tick={CHART.tick} stroke={CHART.grid} tickLine={false} />
                <YAxis tick={CHART.tick} stroke={CHART.grid} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...CHART.tooltip} formatter={(v) => [v, 'Visits']} />
                <Bar dataKey="visits" fill="#2563eb" radius={[3, 3, 0, 0]} maxBarSize={28} />
              </BarChart>
            </ResponsiveContainer>
          )}
        </div>
      </div>
    </div>
  )
}

function EmptyChart({ children }) {
  return (
    <div className="flex h-full items-center justify-center rounded-md border border-dashed border-slate-200 text-xs text-slate-500">
      {children}
    </div>
  )
}

function CustomerPlaceholder() {
  return (
    <div className="flex min-h-[20rem] items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-100/40 p-6">
      <div className="text-center">
        <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-md border border-slate-200 bg-slate-100">
          <User className="h-5 w-5 text-slate-500" aria-hidden="true" />
        </div>
        <h3 className="text-sm font-medium text-slate-800">Select a customer</h3>
        <p className="mx-auto mt-1 max-w-xs text-xs text-slate-500">
          Pick a row to see contact details, recent visits and purchases, social activity and spend trends.
        </p>
      </div>
    </div>
  )
}
