import { useState } from 'react'
import { Link } from 'react-router-dom'

/**
 * The park as a schematic map: the ten guest areas around Main Street Plaza,
 * the gates, parking and the perimeter. Each zone is coloured by the worst
 * thing reported in it in the last hour (the Command Center's `zones`), or, in
 * the crowd layer, by how busy it is. The layout is drawn here; the server
 * only says what is happening in each zone.
 */

// x, y, w, h on a 1000 x 640 canvas.
const LAYOUT = {
  'Perimeter North': { x: 20, y: 10, w: 960, h: 36, kind: 'perimeter' },
  'Dragon Heights': { x: 40, y: 64, w: 210, h: 140 },
  'Enchanted Forest': { x: 268, y: 64, w: 210, h: 140 },
  'Fantasy Kingdom': { x: 496, y: 64, w: 230, h: 140 },
  'Princess Gardens': { x: 744, y: 64, w: 216, h: 140 },
  'Wild West Town': { x: 40, y: 222, w: 210, h: 150 },
  'Main Street Plaza': { x: 268, y: 222, w: 458, h: 150, hub: true },
  'Tomorrow World': { x: 744, y: 222, w: 216, h: 150 },
  'Adventure Land': { x: 40, y: 390, w: 300, h: 110 },
  'Pirate Cove': { x: 660, y: 390, w: 300, h: 110 },
  'Entrance Gates': { x: 358, y: 390, w: 284, h: 110, gate: true },
  'Parking Lot A': { x: 40, y: 518, w: 220, h: 64, kind: 'support' },
  'Parking Lot B': { x: 278, y: 518, w: 220, h: 64, kind: 'support' },
  'Parking Lot C': { x: 516, y: 518, w: 220, h: 64, kind: 'support' },
  'Main Power Station': { x: 754, y: 518, w: 206, h: 64, kind: 'support' },
  'Perimeter South': { x: 20, y: 596, w: 960, h: 34, kind: 'perimeter' },
}

const FILL = {
  crit: { fill: '#fee2e2', stroke: '#ef4444', text: '#991b1b' },
  warn: { fill: '#fef3c7', stroke: '#f59e0b', text: '#92400e' },
  ok: { fill: '#ecfdf5', stroke: '#a7f3d0', text: '#065f46' },
  idle: { fill: '#f4f4f5', stroke: '#e4e4e7', text: '#52525b' },
}

/** Crowd layer: shade by people per camera, relative to the busiest zone. */
function crowdFill(people, max) {
  if (people == null || !max) return { fill: '#f4f4f5', stroke: '#e4e4e7', text: '#52525b' }
  const t = Math.max(0, Math.min(1, people / max))
  // White to Cloudera Orange.
  const mix = (a, b) => Math.round(a + (b - a) * t)
  const fill = `rgb(${mix(255, 255)}, ${mix(247, 140)}, ${mix(237, 80)})`
  return { fill, stroke: t > 0.66 ? '#ea580c' : '#fdba74', text: t > 0.66 ? '#7c2d12' : '#9a3412' }
}

const DOMAIN_BADGES = [
  { key: 'safety', label: 'S', title: 'safety events', color: '#ef4444' },
  { key: 'security', label: 'X', title: 'security events', color: '#2563eb' },
  { key: 'maintenance', label: 'M', title: 'maintenance due', color: '#f59e0b' },
  { key: 'anomalies', label: 'A', title: 'sensor alarms', color: '#0d9488' },
]

export default function ZoneMap({ zones = [], onSelect = null, selected = null }) {
  const [layer, setLayer] = useState('status')
  const byKey = new Map(zones.map((z) => [z.key, z]))
  const maxPeople = Math.max(0, ...zones.map((z) => z.avgPeople || 0))

  return (
    <div>
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex overflow-hidden rounded-md border border-slate-300 text-xs" role="group" aria-label="Map layer">
          {[['status', 'Status'], ['crowd', 'Crowd']].map(([k, l]) => (
            <button key={k} type="button" onClick={() => setLayer(k)} aria-pressed={layer === k}
              className={`px-2.5 py-1 ${layer === k ? 'bg-brand-500 font-semibold text-white' : 'text-slate-700 hover:bg-slate-100'}`}>{l}</button>
          ))}
        </div>
        <div className="hidden flex-wrap items-center gap-3 text-[11px] text-slate-500 sm:flex">
          {layer === 'status' ? (
            <>
              <Legend color="#ef4444" label="critical" />
              <Legend color="#f59e0b" label="high" />
              <Legend color="#a7f3d0" label="normal" />
              {DOMAIN_BADGES.map((b) => <Legend key={b.key} color={b.color} label={b.title} round />)}
            </>
          ) : (
            <span>People per camera, last hour; darker is busier</span>
          )}
        </div>
      </div>
      <svg viewBox="0 0 1000 640" className="h-auto w-full" role="img" aria-label="Park zone map">
        <rect x="0" y="0" width="1000" height="640" rx="12" fill="#fafafa" />
        {Object.entries(LAYOUT).map(([key, box]) => {
          const z = byKey.get(key)
          const quiet = !z || (z.status === 'ok' && !z.safety && !z.security && !z.maintenance && !z.anomalies)
          const colors = layer === 'crowd'
            ? crowdFill(z?.avgPeople, maxPeople)
            : FILL[z ? (quiet && box.kind ? 'idle' : z.status) : 'idle']
          const active = selected === key
          const badges = layer === 'status' ? DOMAIN_BADGES.filter((b) => z?.[b.key] > 0) : []
          const body = (
            <g className={onSelect ? 'cursor-pointer' : ''} onClick={onSelect ? () => onSelect(key) : undefined}>
              <title>{tooltip(key, z)}</title>
              <rect x={box.x} y={box.y} width={box.w} height={box.h} rx={box.kind === 'perimeter' ? 6 : 10}
                fill={colors.fill} stroke={active ? '#ff540c' : colors.stroke} strokeWidth={active ? 3 : z?.status === 'crit' ? 2.5 : 1.5}
                strokeDasharray={box.kind === 'perimeter' ? '6 4' : undefined} />
              <text x={box.x + 12} y={box.y + (box.kind === 'perimeter' ? 23 : 28)} fontSize={box.kind ? 15 : 19} fontWeight="600" fill={colors.text}>{key}</text>
              {!box.kind && z && (
                <text x={box.x + 12} y={box.y + 52} fontSize="15" fill="#52525b">
                  {layer === 'crowd'
                    ? `${z.avgPeople ?? '-'} per camera`
                    : `${z.visitors ?? 0} guests${z.avgWaitMinutes ? ` · ${z.avgWaitMinutes}m wait` : ''}`}
                </text>
              )}
              {box.kind === 'support' && z && layer === 'crowd' && z.avgPeople != null && (
                <text x={box.x + 12} y={box.y + 48} fontSize="14" fill="#52525b">{z.avgPeople} per camera</text>
              )}
              {badges.map((b, n) => (
                <g key={b.key} transform={`translate(${box.x + box.w - 22 - n * 34}, ${box.y + (box.kind === 'perimeter' ? 17 : 22)})`}>
                  <circle r="14" fill={b.color} />
                  <text textAnchor="middle" y="5" fontSize="14" fontWeight="700" fill="#fff">{z[b.key] > 9 ? '9+' : z[b.key]}</text>
                </g>
              ))}
            </g>
          )
          return <g key={key}>{body}</g>
        })}
      </svg>
      <p className="mt-1 text-[11px] text-slate-500">
        Badges count the last hour. Open a domain for detail: <Link to="/safety" className="text-brand-600 hover:underline">safety</Link>,{' '}
        <Link to="/security" className="text-brand-600 hover:underline">security</Link>,{' '}
        <Link to="/maintenance" className="text-brand-600 hover:underline">maintenance</Link>,{' '}
        <Link to="/guest-flow" className="text-brand-600 hover:underline">guest flow</Link>.
      </p>
    </div>
  )
}

function tooltip(key, z) {
  if (!z) return `${key}: nothing reported`
  return [
    key,
    `${z.safety} safety, ${z.security} security, ${z.anomalies} sensor alarms, ${z.maintenance} maintenance (last hour)`,
    z.visitors != null ? `${z.visitors} guests, ${z.avgWaitMinutes ?? 0} min average wait` : null,
    z.avgPeople != null ? `${z.avgPeople} people per camera` : null,
  ].filter(Boolean).join('\n')
}

function Legend({ color, label, round = false }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className={`inline-block h-2.5 w-2.5 ${round ? 'rounded-full' : 'rounded-sm'}`} style={{ background: color }} />
      {label}
    </span>
  )
}
