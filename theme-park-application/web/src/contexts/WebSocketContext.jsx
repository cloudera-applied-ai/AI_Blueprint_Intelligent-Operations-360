import { createContext, useContext, useEffect, useState, useRef, useCallback, useMemo } from 'react'
import { useSettings } from './SettingsContext'
import { useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { apiGet } from '../services/api'

const WebSocketContext = createContext()

// Backoff between reconnect attempts. After the last entry it keeps retrying at
// that interval: an ops screen left open overnight must recover on its own once
// the backend comes back, rather than giving up after N attempts.
const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 15000, 30000]

// While the socket is down, the live state is read over HTTP at this interval.
// A proxy in front of the application may not pass WebSocket upgrades (the
// Cloudera AI application proxy is the case in point), and /api/live/state goes
// through as an ordinary request.
const POLL_MS = 10000

/**
 * Fold one generator message into the live park state.
 *
 * Pure, and applied through a functional state update. The previous handler
 * read `parkData` from the closure of the socket's onmessage, which was created
 * once per connection — so every update merged into the state as it was when
 * the socket opened. Message types are the generator's (src/ws in the
 * generator): park_state_update carries the full live state every tick, so the
 * incremental messages only patch what it does not carry.
 */
function applyMessage(prev, { type, data }) {
  switch (type) {
    case 'initial_data':
    case 'park_state_update':
      return { ...prev, ...data }
    case 'weather_update':
      return { ...prev, weather: data }
    case 'sentiment_update':
      return { ...prev, sentiment: data }
    default:
      return prev
  }
}

/**
 * WebSocket provider for the generator's live channel (/ws).
 *
 * Heartbeats are protocol-level ping frames sent by the server, which the
 * browser answers automatically; there is no application-level ping.
 */
export function WebSocketProvider({ children }) {
  const { settings } = useSettings()
  const queryClient = useQueryClient()
  const url = settings.dataGenerator.websocketUrl
  const showAlerts = settings.ui?.showRealTimeAlerts

  const [isConnected, setIsConnected] = useState(false)
  const [connectionStatus, setConnectionStatus] = useState('Disconnected')
  // True while the socket is down but the live state answers over HTTP.
  const [polling, setPolling] = useState(false)
  // Kept across disconnects: an ops screen should show the last known state,
  // marked stale by isConnected, rather than blanking.
  const [parkData, setParkData] = useState(null)
  const [realtimeMovements, setRealtimeMovements] = useState([])

  const wsRef = useRef(null)
  const reconnectTimerRef = useRef(null)
  const attemptsRef = useRef(0)
  const intentionalCloseRef = useRef(false)
  const showAlertsRef = useRef(showAlerts)
  showAlertsRef.current = showAlerts

  const handleMessage = useCallback((message) => {
    switch (message.type) {
      case 'recent_movements':
        if (Array.isArray(message.data) && message.data.length > 0) {
          setRealtimeMovements(message.data)
        }
        return
      case 'new_social_posts': {
        if (!showAlertsRef.current || !Array.isArray(message.data)) return
        const negative = message.data.filter((p) => p.sentiment === 'negative').length
        const positive = message.data.filter((p) => p.sentiment === 'positive').length
        if (negative > positive) toast.error(`${negative} negative social posts`)
        return
      }
      case 'iot_anomalies': {
        if (!showAlertsRef.current || !Array.isArray(message.data)) return
        const critical = message.data.filter((a) => a.severity === 'CRITICAL').length
        if (critical > 0) toast.error(`${critical} critical IoT alert${critical > 1 ? 's' : ''}`)
        return
      }
      case 'simulation_reset':
        queryClient.invalidateQueries()
        setParkData(null)
        setRealtimeMovements([])
        toast.success('Simulation has been reset')
        return
      default:
        setParkData((prev) => applyMessage(prev, message))
    }
  }, [queryClient])

  const clearReconnect = () => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }

  const connect = useCallback(() => {
    clearReconnect()
    if (!url || !url.trim()) {
      setConnectionStatus('Not Configured')
      setIsConnected(false)
      return
    }
    if (wsRef.current && wsRef.current.readyState <= WebSocket.OPEN) return

    intentionalCloseRef.current = false
    setConnectionStatus('Connecting...')

    let ws
    try {
      ws = new WebSocket(url)
    } catch (error) {
      console.error('WebSocket connection failed:', error)
      setConnectionStatus('Connection Failed')
      return
    }
    wsRef.current = ws

    ws.onopen = () => {
      attemptsRef.current = 0
      setIsConnected(true)
      setConnectionStatus('Connected')
    }

    ws.onmessage = (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message?.type && message.type !== 'pong') handleMessage(message)
    }

    ws.onerror = () => {
      setConnectionStatus('Connection Error')
    }

    ws.onclose = (event) => {
      if (wsRef.current === ws) wsRef.current = null
      setIsConnected(false)
      if (intentionalCloseRef.current || event.code === 1000) {
        setConnectionStatus('Disconnected')
        return
      }
      const delay = RECONNECT_DELAYS_MS[Math.min(attemptsRef.current, RECONNECT_DELAYS_MS.length - 1)]
      attemptsRef.current += 1
      setConnectionStatus(`Reconnecting in ${Math.ceil(delay / 1000)}s (attempt ${attemptsRef.current})`)
      reconnectTimerRef.current = setTimeout(connect, delay)
    }
  }, [url, handleMessage])

  const disconnect = useCallback(() => {
    clearReconnect()
    intentionalCloseRef.current = true
    if (wsRef.current) {
      wsRef.current.close(1000, 'Intentional disconnect')
      wsRef.current = null
    }
    setIsConnected(false)
    setConnectionStatus('Disconnected')
    attemptsRef.current = 0
  }, [])

  const sendMessage = useCallback((message) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(message))
      return true
    }
    return false
  }, [])

  const reconnectManually = useCallback(() => {
    disconnect()
    attemptsRef.current = 0
    setTimeout(connect, 250)
  }, [connect, disconnect])

  useEffect(() => {
    connect()
    return disconnect
  }, [connect, disconnect])

  useEffect(() => {
    if (isConnected) {
      setPolling(false)
      return undefined
    }
    let cancelled = false
    const poll = async () => {
      try {
        const state = await apiGet(settings, '/api/live/state')
        if (cancelled) return
        setParkData((prev) => applyMessage(prev, { type: 'initial_data', data: state }))
        setPolling(true)
      } catch {
        if (!cancelled) setPolling(false)
      }
    }
    poll()
    const timer = setInterval(poll, POLL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [isConnected, settings])

  // Reconnect straight away when the tab comes back, instead of waiting out a
  // backoff timer that browsers throttle in background tabs.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !wsRef.current) {
        attemptsRef.current = 0
        connect()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [connect])

  const value = useMemo(() => ({
    isConnected,
    polling,
    connectionStatus,
    parkData,
    realtimeMovements,
    connect,
    disconnect,
    reconnectManually,
    sendMessage,
  }), [isConnected, polling, connectionStatus, parkData, realtimeMovements, connect, disconnect, reconnectManually, sendMessage])

  return (
    <WebSocketContext.Provider value={value}>
      {children}
    </WebSocketContext.Provider>
  )
}

export function useWebSocket() {
  const context = useContext(WebSocketContext)
  if (context === undefined) {
    throw new Error('useWebSocket must be used within a WebSocketProvider')
  }
  return context
}
