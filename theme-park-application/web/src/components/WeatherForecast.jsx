import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Cloud,
  Sun,
  CloudRain,
  Zap,
  CloudSnow,
  Wind,
  Droplets,
  Eye,
  SunMedium,
  Sunrise,
  Sunset,
  AlertTriangle,
  Loader2
} from 'lucide-react'
import { useSettings } from '../contexts/SettingsContext'
import { useWebSocket } from '../contexts/WebSocketContext'
import { apiGet } from '../services/api'

const SEVERE = ['thunderstorm', 'storm']
const WET = ['rain', 'drizzle', 'thunderstorm', 'storm', 'snow']

function WeatherIcon({ condition, className = 'h-4 w-4' }) {
  switch (condition?.toLowerCase()) {
    case 'sunny':
    case 'clear':
      return <Sun className={`${className} text-amber-700`} aria-hidden="true" />
    case 'rain':
    case 'drizzle':
      return <CloudRain className={`${className} text-sky-600`} aria-hidden="true" />
    case 'thunderstorm':
    case 'storm':
      return <Zap className={`${className} text-red-600`} aria-hidden="true" />
    case 'snow':
      return <CloudSnow className={`${className} text-sky-800`} aria-hidden="true" />
    default:
      return <Cloud className={`${className} text-slate-600`} aria-hidden="true" />
  }
}

const CONDITION_NOTE = {
  sunny: 'Good conditions for outdoor attractions',
  clear: 'Good visibility across the park',
  cloudy: 'Comfortable for all activities',
  overcast: 'Cool and comfortable',
  rain: 'Some outdoor attractions may be affected',
  drizzle: 'Light rain, most attractions open',
  thunderstorm: 'Severe weather, outdoor attractions closed',
  storm: 'Severe weather, direct guests indoors',
  snow: 'Snow, check outdoor ride status',
}

/** Thresholds for flagging a reading as operationally relevant. */
const statTone = {
  wind: (v) => (v >= 35 ? 'crit' : v >= 20 ? 'warn' : null),
  uv: (v) => (v >= 8 ? 'warn' : null),
  visibility: (v) => (v != null && v < 3 ? 'warn' : null),
}
const TONE_TEXT = { warn: 'text-amber-700', crit: 'text-red-600' }

export default function WeatherForecast() {
  const { settings } = useSettings()
  const { isConnected, parkData } = useWebSocket()

  // The generator owns live weather; its record carries the hourly forecast,
  // so there is no separate forecast request.
  const { data: currentWeather, isLoading: currentLoading } = useQuery({
    queryKey: ['currentWeather'],
    queryFn: ({ signal }) => apiGet(settings, '/api/live/weather', { signal }),
    refetchInterval: (isConnected && parkData) ? false : settings.ui.refreshInterval,
    enabled: !!settings.dataGenerator.endpoint,
    staleTime: 10000, // Weather updates every 10 seconds
    gcTime: 5 * 60 * 1000,
    retry: 3,
    retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000)
  })

  const weather = useMemo(() =>
    parkData?.weather || currentWeather,
    [parkData?.weather, currentWeather]
  )

  const hourly = useMemo(() => (weather?.hourlyForecast || []).slice(0, 8), [weather?.hourlyForecast])
  const outlook = useMemo(() => {
    const all = weather?.hourlyForecast || []
    if (!all.length) return null
    return {
      high: Math.max(...all.map((h) => h.temperature)),
      low: Math.min(...all.map((h) => h.temperature)),
      maxPrecip: Math.max(...all.map((h) => h.precipitationChance || 0)),
      maxWind: Math.max(...all.map((h) => h.windSpeed || 0)),
      wetHour: all.find((h) => WET.includes(h.condition?.toLowerCase())),
    }
  }, [weather?.hourlyForecast])

  if (currentLoading) {
    return (
      <div className="flex h-40 items-center justify-center gap-2 font-mono text-xs text-slate-600">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading weather…
      </div>
    )
  }

  if (!weather) {
    return (
      <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-slate-600">
        <Cloud className="h-6 w-6 text-slate-400" aria-hidden="true" />
        Weather feed unavailable
      </div>
    )
  }

  const condition = weather.condition?.toLowerCase()
  const severe = SEVERE.includes(condition)
  const wet = WET.includes(condition)

  const stats = [
    { key: 'humidity', label: 'Humidity', icon: Droplets, value: weather.humidity, unit: '%' },
    { key: 'wind', label: 'Wind', icon: Wind, value: weather.windSpeed, unit: 'mph', tone: statTone.wind(weather.windSpeed) },
    { key: 'visibility', label: 'Visibility', icon: Eye, value: weather.visibility, unit: 'mi', tone: statTone.visibility(weather.visibility) },
    { key: 'uv', label: 'UV index', icon: SunMedium, value: weather.uvIndex, unit: '', tone: statTone.uv(weather.uvIndex) },
  ]

  return (
    <div className="space-y-3">
      {/* Current conditions */}
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-slate-200 bg-slate-50/60">
          <WeatherIcon condition={condition} className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold capitalize text-slate-900">{weather.condition || 'Unknown'}</p>
          <p className="truncate text-xs text-slate-600">{CONDITION_NOTE[condition] || 'Current conditions'}</p>
        </div>
        <div className="text-right">
          <p className="font-mono text-2xl font-semibold tabular-nums text-slate-950">{weather.temperature}°F</p>
          {outlook && (
            <p className="font-mono text-[11px] tabular-nums text-slate-600">H {outlook.high}° · L {outlook.low}°</p>
          )}
        </div>
      </div>

      {/* Readings: label above value so long values never collide with the label. */}
      <dl className="grid grid-cols-4 divide-x divide-slate-200 rounded-md border border-slate-200 bg-slate-50/40">
        {stats.map(({ key, label, icon: Icon, value, unit, tone }) => (
          <div key={key} className="min-w-0 px-2 py-1.5">
            <dt className="flex items-center gap-1 truncate text-[10px] uppercase tracking-wider text-slate-500">
              <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{label}</span>
            </dt>
            <dd className={`mt-0.5 whitespace-nowrap font-mono text-sm tabular-nums ${TONE_TEXT[tone] || 'text-slate-900'}`}>
              {value ?? '—'}
              {value != null && unit && <span className="ml-0.5 text-[10px] text-slate-500">{unit}</span>}
            </dd>
          </div>
        ))}
      </dl>

      {weather.sunrise && weather.sunset && (
        <div className="flex items-center gap-4 font-mono text-[11px] text-slate-600">
          <span className="flex items-center gap-1.5"><Sunrise className="h-3.5 w-3.5 text-amber-700" aria-hidden="true" />{weather.sunrise}</span>
          <span className="flex items-center gap-1.5"><Sunset className="h-3.5 w-3.5 text-brand-600" aria-hidden="true" />{weather.sunset}</span>
        </div>
      )}

      {/* Hourly forecast */}
      <div>
        <p className="mb-1.5 flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
          <span>Next hours</span>
          {outlook && (
            <span className="font-mono normal-case tracking-normal">
              precip max {outlook.maxPrecip}% · wind max {outlook.maxWind} mph
            </span>
          )}
        </p>
        {hourly.length === 0 ? (
          <p className="text-xs text-slate-500">No forecast available</p>
        ) : (
          <div className="grid grid-cols-4 gap-1 sm:grid-cols-8">
            {hourly.map((h, i) => {
              const windTone = statTone.wind(h.windSpeed || 0)
              return (
                <div key={i} className="min-w-0 rounded border border-slate-200 bg-slate-50/40 px-1 py-1.5 text-center">
                  <p className="font-mono text-[10px] tabular-nums text-slate-500">{h.hour}</p>
                  <div className="my-1 flex justify-center"><WeatherIcon condition={h.condition} className="h-3.5 w-3.5" /></div>
                  <p className="font-mono text-sm font-semibold tabular-nums text-slate-900">{h.temperature}°</p>
                  <p className={`font-mono text-[10px] tabular-nums ${h.precipitationChance > 0 ? 'text-sky-600' : 'text-slate-400'}`}>
                    {h.precipitationChance || 0}%
                  </p>
                  <p className={`font-mono text-[10px] tabular-nums ${TONE_TEXT[windTone] || 'text-slate-500'}`}>
                    {h.windSpeed ?? '—'}<span className="text-slate-400">mph</span>
                  </p>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Advisory: current severe weather, or wet weather coming up. */}
      {(wet || outlook?.wetHour) && (
        <div className={`flex items-start gap-2 rounded border px-2.5 py-2 text-xs ${severe ? 'border-red-500/40 bg-red-500/10 text-red-700' : 'border-amber-400/30 bg-amber-400/10 text-amber-800'}`}>
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <p>
            {severe
              ? 'Severe weather: outdoor attractions may close. Confirm attraction status with guest services.'
              : wet
                ? 'Wet weather may affect outdoor attractions. Indoor attractions and shows remain open.'
                : `${outlook.wetHour.condition} forecast from ${outlook.wetHour.hour}.`}
          </p>
        </div>
      )}
    </div>
  )
}
