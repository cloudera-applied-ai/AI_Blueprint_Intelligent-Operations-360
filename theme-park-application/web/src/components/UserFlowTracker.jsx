import { useMemo, useState, useEffect } from 'react'
import { ArrowRight, Clock, MapPin, Loader2, FerrisWheel, Utensils, ShoppingBag, Moon, Footprints } from 'lucide-react'
import { format } from 'date-fns'
import { usePinecone } from '../contexts/PineconeContext'

// `data` is the generator's movement records (/api/live/movements or the
// WebSocket feed): { userId, timestamp, area, activity: { type, from, to }, duration, waitTime }.
export default function UserFlowTracker({ data, loading = false, currentVisitorCount = 0 }) {
  // Names come from the customer record, so this works without vector search.
  const { batchResolveUserNames } = usePinecone()
  const [userNames, setUserNames] = useState({}) // Cache for userID -> name mappings
  const [isResolvingNames, setIsResolvingNames] = useState(false)

  const processedMovements = useMemo(() => {
    if (!data || !Array.isArray(data)) return []
    
    return data
      .slice(0, 20) // Show latest 20 movements
      .map(movement => ({
        ...movement,
        timestamp: new Date(movement.timestamp),
        activityType: movement.activity?.type || 'movement',
        activityName: movement.activity?.name || movement.area,
        duration: movement.duration || 0
      }))
      .sort((a, b) => b.timestamp - a.timestamp)
  }, [data])

  const uniqueUserIds = useMemo(() => {
    return [...new Set(processedMovements.map(m => m.userId).filter(Boolean))]
  }, [processedMovements])

  useEffect(() => {
    if (uniqueUserIds.length === 0) return

    const resolveNamesBatch = async () => {
      const uncachedUserIds = uniqueUserIds.filter(userId => !userNames[userId])
      
      if (uncachedUserIds.length === 0) return

      setIsResolvingNames(true)
      try {
        const resolvedNames = await batchResolveUserNames(uncachedUserIds)
        setUserNames(prev => ({
          ...prev,
          ...resolvedNames
        }))
      } catch (error) {
        console.error('Batch name resolution failed:', error)
      } finally {
        setIsResolvingNames(false)
      }
    }

    resolveNamesBatch()
    // userNames is read only to skip ids already resolved; depending on it
    // would re-run the effect after every resolution.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uniqueUserIds, batchResolveUserNames])

  const getDisplayName = (userId) => {
    // Priority 1: Resolved customer name
    if (userNames[userId]) {
      return userNames[userId]
    }

    // Priority 2: Check movement personal info
    const movement = processedMovements.find(m => m.userId === userId)
    if (movement?.personalInfo) {
      const { firstName, lastName, name } = movement.personalInfo
      if (name) return name
      if (firstName && lastName) return `${firstName} ${lastName}`
      if (firstName) return firstName
    }

    // Unresolved: show the id rather than invent a name.
    return userId
  }

  if (loading) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 font-mono text-xs text-slate-600">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading guest movements…
      </div>
    )
  }

  const hasMovementsButNoCurrentVisitors = processedMovements.length > 0 && currentVisitorCount === 0

  if (!processedMovements.length) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-1 text-xs text-slate-600">
        <ArrowRight className="h-5 w-5 text-slate-400" aria-hidden="true" />
        No movements in the last 10 minutes
      </div>
    )
  }

  if (hasMovementsButNoCurrentVisitors) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-1 text-xs text-slate-600">
        <Clock className="h-5 w-5 text-amber-600" aria-hidden="true" />
        No guests currently in the park
        <span className="text-slate-500">Earlier movements exist but no one is in an area now</span>
      </div>
    )
  }

  return (
    <div>
      <ActivitySummary movements={processedMovements} />

      <div className="max-h-[26rem] overflow-y-auto scrollbar-thin">
        <table className="w-full text-xs">
          <thead className="sticky top-0 z-10 bg-slate-50">
            <tr className="text-left text-[10px] uppercase tracking-wider text-slate-500">
              <th className="px-3 py-1.5 font-medium">Time</th>
              <th className="px-3 py-1.5 font-medium">Activity</th>
              <th className="hidden px-3 py-1.5 font-medium sm:table-cell">Guest</th>
              <th className="px-3 py-1.5 font-medium">Where</th>
              <th className="px-3 py-1.5 text-right font-medium">Dur</th>
              <th className="px-3 py-1.5 text-right font-medium">Wait</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {processedMovements.map((movement) => {
              const Icon = ACTIVITY_ICONS[movement.activityType] || MapPin
              const wait = movement.waitTime || 0
              const waitTone = wait >= 60 ? 'text-red-600' : wait >= 30 ? 'text-amber-700' : 'text-slate-600'
              const isWalk = movement.activityType === 'walk' && movement.activity?.from && movement.activity?.to
              return (
                <tr key={`${movement.userId}-${movement.timestamp.getTime()}`} className="hover:bg-slate-200/40">
                  <td className="whitespace-nowrap px-3 py-1.5 font-mono tabular-nums text-slate-500">{format(movement.timestamp, 'HH:mm:ss')}</td>
                  <td className="px-3 py-1.5">
                    <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] ${ACTIVITY_STYLES[movement.activityType] || ACTIVITY_STYLES.walk}`}>
                      <Icon className="h-3 w-3" aria-hidden="true" />
                      {movement.activityType}
                    </span>
                  </td>
                  <td className="hidden max-w-[12rem] px-3 py-1.5 sm:table-cell">
                    <span className="flex items-center gap-1.5 truncate text-slate-800" title={movement.userId}>
                      <span className="truncate">{getDisplayName(movement.userId)}</span>
                      {isResolvingNames && !userNames[movement.userId] && (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin text-slate-500" aria-label="Resolving name" />
                      )}
                    </span>
                  </td>
                  <td className="max-w-0 px-3 py-1.5 text-slate-700">
                    {isWalk ? (
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="truncate">{movement.activity.from}</span>
                        <ArrowRight className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
                        <span className="truncate">{movement.activity.to}</span>
                      </span>
                    ) : (
                      <span className="block truncate" title={movement.activityName}>
                        {movement.activityName}
                        {movement.activity?.gateDelay && movement.activity?.enteredThrough && (
                          <span className="ml-1.5 text-slate-500">gate {movement.activity.enteredThrough}</span>
                        )}
                      </span>
                    )}
                  </td>
                  <td className="whitespace-nowrap px-3 py-1.5 text-right font-mono tabular-nums text-slate-600">
                    {movement.duration > 0 ? `${movement.duration}m` : '—'}
                  </td>
                  <td className={`whitespace-nowrap px-3 py-1.5 text-right font-mono tabular-nums ${waitTone}`}>
                    {wait > 0 ? `${wait}m${movement.activity?.gateDelay ? ' gate' : ''}` : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const ACTIVITY_ICONS = { attraction: FerrisWheel, restaurant: Utensils, shop: ShoppingBag, rest: Moon, walk: Footprints }

const ACTIVITY_STYLES = {
  attraction: 'border-secondary-500/40 bg-secondary-500/10 text-secondary-700',
  restaurant: 'border-brand-500/40 bg-brand-500/10 text-brand-700',
  shop: 'border-sky-500/30 bg-sky-500/10 text-sky-700',
  rest: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
  walk: 'border-slate-300 bg-slate-200/60 text-slate-700',
}

function ActivitySummary({ movements }) {
  const summary = useMemo(() => {
    const counts = {}
    const areas = new Set()
    let waits = 0
    let waited = 0
    movements.forEach((movement) => {
      counts[movement.activityType] = (counts[movement.activityType] || 0) + 1
      if (movement.area) areas.add(movement.area)
      if (movement.waitTime > 0) { waits += movement.waitTime; waited += 1 }
    })
    return { counts, areas: areas.size, avgWait: waited ? Math.round(waits / waited) : null }
  }, [movements])

  const items = [
    ['Attractions', summary.counts.attraction || 0],
    ['Dining', summary.counts.restaurant || 0],
    ['Shopping', summary.counts.shop || 0],
    ['Areas', summary.areas],
    ['Avg wait', summary.avgWait == null ? '—' : `${summary.avgWait}m`],
  ]
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-slate-200 px-3 py-1.5 font-mono text-[11px] text-slate-600">
      <span>last {movements.length}</span>
      {items.map(([label, value]) => (
        <span key={label}>{label.toLowerCase()} <span className="text-slate-900">{value}</span></span>
      ))}
    </div>
  )
}
