import { useMemo, useState } from 'react'
import {
  ResponsiveContainer, AreaChart, Area, BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid,
} from 'recharts'
import { Package, DollarSign, Utensils, Receipt, ShoppingBag, CloudRain, TrendingUp, Trash2 } from 'lucide-react'
import { Panel, Kpi, Table, StatusPill, Empty, fmt, CHART_COLORS, chart } from './ui'

const TYPE_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'merchandise', label: 'Merchandise' },
  { key: 'food', label: 'Food & beverage' },
]

function TrendCell({ value }) {
  if (value == null) return <span className="text-secondary-700">new</span>
  const color = value > 20 ? 'text-emerald-600' : value < -20 ? 'text-red-700' : 'text-slate-600'
  return <span className={color}>{value > 0 ? '+' : ''}{fmt.dec(value)}%</span>
}

export default function SourcingView({ data }) {
  const { kpis } = data
  const [typeFilter, setTypeFilter] = useState('all')

  // Categories ordered by revenue, so the stack and legend read biggest first.
  const categoryKeys = useMemo(() => data.categories.map((c) => c.category), [data.categories])

  const items = useMemo(
    () => data.items.filter((i) => typeFilter === 'all' || i.purchaseType === typeFilter),
    [data.items, typeFilter],
  )

  // Sales with no recorded shop are reported beside the chart, not as an outlet.
  const topLocations = useMemo(() => data.locations.filter((l) => l.attributed).slice(0, 12), [data.locations])
  const unattributed = data.locations.find((l) => !l.attributed)

  // Sensors that need a visit now lead the consumables list.
  const consumables = useMemo(() => [...data.consumables].sort((a, b) =>
    (b.needsServiceNow ? 1 : 0) - (a.needsServiceNow ? 1 : 0)), [data.consumables])

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-8">
        <Kpi label="Merch units" icon={Package} value={fmt.num(kpis.merchandiseUnits.current)} delta={kpis.merchandiseUnits} />
        <Kpi label="Merch revenue" icon={DollarSign} value={fmt.money(kpis.merchandiseRevenue.current)} delta={kpis.merchandiseRevenue} />
        <Kpi label="F&B revenue" icon={Utensils} value={fmt.money(kpis.foodRevenue.current)} delta={kpis.foodRevenue} />
        <Kpi label="F&B transactions" icon={Receipt} value={fmt.num(kpis.foodTransactions.current)} delta={kpis.foodTransactions} />
        <Kpi label="Avg merch basket" icon={ShoppingBag} value={fmt.money(kpis.avgMerchandiseBasket)} />
        <Kpi label="Weather-driven" icon={CloudRain} value={fmt.pct(kpis.weatherDrivenSharePercent)} hint="Merch revenue in baskets with a weather item matching the day" />
        <Kpi label="Items trending" icon={TrendingUp} value={<>{kpis.itemsTrendingUp}<span className="text-emerald-600">↑</span> {kpis.itemsTrendingDown}<span className="text-red-600">↓</span></>} hint="Units moved more than 20% vs the previous period" />
        <Kpi label="Consumables" icon={Trash2} value={fmt.num(kpis.consumablesNeedingService)}
          tone={kpis.consumablesNeedingService > 0 ? 'warn' : 'good'} hint="Restroom supplies low or bins full now" />
      </div>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <Panel title="Demand by category" subtitle="Daily units sold" className="xl:col-span-2">
          {data.dailyByCategory.length === 0 ? <Empty /> : (
            <div className="h-64">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data.dailyByCategory} margin={{ top: 5, right: 10, left: -12, bottom: 0 }}>
                  <CartesianGrid {...chart.grid} />
                  <XAxis dataKey="day" tickFormatter={fmt.day} {...chart.axis} minTickGap={20} />
                  <YAxis {...chart.axis} allowDecimals={false} />
                  <Tooltip {...chart.tooltip} />
                  <Legend {...chart.legend} />
                  {categoryKeys.map((key, i) => (
                    <Area key={key} type="monotone" dataKey={key} stackId="units" stroke={CHART_COLORS[i % CHART_COLORS.length]}
                      fill={CHART_COLORS[i % CHART_COLORS.length]} fillOpacity={0.25} />
                  ))}
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel title={`Consumables · ${kpis.consumablesNeedingService} to service`} subtitle="Restroom supply and waste bin levels from smart sensors" bodyClassName="">
          <Table
            rows={consumables}
            maxHeight="max-h-72"
            columns={[
              { key: 'needsServiceNow', label: 'Now', render: (r) => <StatusPill ok={r.needsServiceNow == null ? null : !r.needsServiceNow} okLabel="OK" badLabel={r.action === 'restock' ? 'Restock' : 'Empty'} /> },
              { key: 'deviceId', label: 'Sensor', render: (r) => <span className="block max-w-[12rem]" title={`${r.label} · ${r.zone}`}><span className="block truncate font-mono text-[11px] text-slate-900">{r.deviceId}</span><span className="block truncate text-[10px] text-slate-500">{r.label} · {r.zone}</span></span> },
              { key: 'threshold', label: 'At', align: 'right', render: (r) => <span className="text-slate-600">{r.metric === 'supply_level' ? `<${r.threshold}%` : `≥${r.threshold}%`}</span> },
              { key: 'latest', label: 'Latest', align: 'right', render: (r) => <span className={r.needsServiceNow ? 'text-red-700' : ''}>{fmt.pct(r.latest)}</span> },
              { key: 'serviceEventsPerDay', label: 'Svc/d', align: 'right', render: (r) => fmt.dec(r.serviceEventsPerDay) },
            ]}
          />
        </Panel>
      </div>

      <Panel
        title="Item demand and cover"
        subtitle={data.notes.forecastUnits}
        bodyClassName=""
        actions={(
          <div className="flex overflow-hidden rounded-md border border-slate-300 text-xs" role="group" aria-label="Filter items">
            {TYPE_FILTERS.map((f) => (
              <button key={f.key} type="button" onClick={() => setTypeFilter(f.key)}
                className={`px-2.5 py-1 transition-colors ${typeFilter === f.key ? 'bg-brand-500 font-semibold text-white' : 'text-slate-700 hover:bg-slate-200'}`}
                aria-pressed={typeFilter === f.key}>
                {f.label}
              </button>
            ))}
          </div>
        )}
      >
        <Table
          rows={items}
          maxHeight="max-h-[26rem]"
          columns={[
            { key: 'item', label: 'Item', render: (r) => <span className="capitalize text-slate-900">{r.item}</span> },
            { key: 'category', label: 'Category', className: 'hidden sm:table-cell', render: (r) => <span className="capitalize text-slate-600">{r.category}</span> },
            { key: 'units', label: 'Units', align: 'right', render: (r) => fmt.num(r.units) },
            { key: 'unitsPerDay', label: 'Per day', align: 'right', render: (r) => fmt.dec(r.unitsPerDay) },
            { key: 'trendPercent', label: 'Trend', align: 'right', render: (r) => <TrendCell value={r.trendPercent} /> },
            { key: 'listRevenue', label: 'List rev', align: 'right', className: 'hidden md:table-cell', render: (r) => fmt.money(r.listRevenue) },
            { key: 'locations', label: 'Outlets', align: 'right', className: 'hidden md:table-cell', render: (r) => (r.purchaseType === 'merchandise' && r.locations === 0 ? '—' : r.locations) },
            { key: 'forecastUnits', label: 'Next 14d', align: 'right', render: (r) => <span className="font-semibold text-brand-700">{fmt.num(r.forecastUnits)}</span> },
          ]}
        />
      </Panel>

      <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
        <Panel title="Outlets by list revenue" subtitle={`Restaurants and shops, with their top-moving item. ${data.notes.listRevenue}`}>
          {unattributed && (
            <p className="mb-3 rounded border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-xs text-amber-800">
              <span className="font-mono">{fmt.money(unattributed.listRevenue)}</span> of merchandise (<span className="font-mono">{fmt.num(unattributed.units)}</span> units) has no shop recorded in the source data, so it can&rsquo;t be attributed to an outlet.
            </p>
          )}
          {topLocations.length === 0 ? <Empty /> : (
            <div className="h-72">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={topLocations} layout="vertical" margin={{ top: 5, right: 10, left: 0, bottom: 0 }}>
                  <CartesianGrid {...chart.gridV} />
                  <XAxis type="number" {...chart.axis} tickFormatter={(v) => fmt.money(v)} />
                  <YAxis type="category" dataKey="location" {...chart.axis} width={130} />
                  <Tooltip {...chart.tooltip} formatter={(v) => fmt.money(v)} labelFormatter={(l) => {
                    const loc = topLocations.find((x) => x.location === l)
                    return loc?.topItem ? `${l} · top item: ${loc.topItem}` : l
                  }} />
                  <Bar dataKey="listRevenue" name="List revenue" fill={CHART_COLORS[0]} radius={[0, 2, 2, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>

        <Panel title="Weather-driven lines" subtitle="Units per day of each weather condition: what to stock ahead of a forecast" bodyClassName="">
          <Table
            rows={data.weatherDriven}
            empty="No weather-line sales this period"
            maxHeight="max-h-[22rem]"
            columns={[
              { key: 'item', label: 'Item', render: (r) => <span className="text-slate-900">{r.item}</span> },
              { key: 'condition', label: 'Condition', render: (r) => <span className="capitalize text-slate-600">{r.condition}</span> },
              { key: 'conditionDays', label: 'Days', align: 'right' },
              { key: 'units', label: 'Units', align: 'right', render: (r) => fmt.num(r.units) },
              { key: 'unitsPerConditionDay', label: 'Per day', align: 'right', render: (r) => <span className="font-semibold text-brand-700">{fmt.dec(r.unitsPerConditionDay)}</span> },
            ]}
          />
        </Panel>
      </div>
    </div>
  )
}
