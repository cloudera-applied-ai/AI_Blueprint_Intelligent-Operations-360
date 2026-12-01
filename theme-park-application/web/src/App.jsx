import { lazy, Suspense } from 'react'
import { Routes, Route, Navigate, useLocation, useSearchParams } from 'react-router-dom'
import Layout from './components/Layout'
import ErrorBoundary from './components/ErrorBoundary'
import { SettingsProvider } from './contexts/SettingsContext'
import { WebSocketProvider } from './contexts/WebSocketContext'
import { PineconeProvider } from './contexts/PineconeContext'

// Every page is its own chunk. The default route (Command Center) draws with
// inline SVG, so the first load fetches the shell and that page only; recharts
// and the heavier pages arrive when they are first visited.
const CommandCenter = lazy(() => import('./pages/CommandCenter'))
const Safety = lazy(() => import('./pages/Safety'))
const Security = lazy(() => import('./pages/Security'))
const Maintenance = lazy(() => import('./pages/Maintenance'))
const GuestFlow = lazy(() => import('./pages/GuestFlow'))
const Incidents = lazy(() => import('./pages/Incidents'))
const Playbooks = lazy(() => import('./pages/Playbooks'))
const AgentDashboard = lazy(() => import('./pages/AgentDashboard'))
const Dashboard = lazy(() => import('./pages/Dashboard'))
const CustomerInsights = lazy(() => import('./pages/CustomerInsights'))
const Sourcing = lazy(() => import('./pages/Sourcing'))
const CruiseTracking = lazy(() => import('./pages/CruiseTracking'))
const Settings = lazy(() => import('./pages/Settings'))

/** Old addresses, kept so bookmarks land somewhere sensible. */
function LegacyPark360() {
  const [params] = useSearchParams()
  const persona = params.get('persona')
  const to = persona === 'engineering' ? '/maintenance' : persona === 'sourcing' ? '/business/sourcing' : '/safety'
  return <Navigate to={to} replace />
}

function PageFallback() {
  return (
    <div className="flex items-center justify-center py-24 font-mono text-xs uppercase tracking-wider text-slate-500" role="status">
      Loading…
    </div>
  )
}

/**
 * Keyed by path, so a page that crashed (or whose chunk failed to load after a
 * deploy) is retried on the next navigation instead of staying broken.
 */
function RouteBoundary({ children }) {
  const { pathname } = useLocation()
  return <ErrorBoundary key={pathname}>{children}</ErrorBoundary>
}

function App() {
  return (
    <ErrorBoundary>
      <SettingsProvider>
        <WebSocketProvider>
          <PineconeProvider>
            <Layout>
              <RouteBoundary>
                <Suspense fallback={<PageFallback />}>
                  <Routes>
                    <Route path="/" element={<CommandCenter />} />
                    <Route path="/safety" element={<Safety />} />
                    <Route path="/security" element={<Security />} />
                    <Route path="/maintenance" element={<Maintenance />} />
                    <Route path="/guest-flow" element={<GuestFlow />} />
                    <Route path="/incidents" element={<Incidents />} />
                    <Route path="/playbooks" element={<Playbooks />} />
                    <Route path="/agents" element={<AgentDashboard />} />
                    <Route path="/business/commercial" element={<Dashboard />} />
                    <Route path="/business/guests" element={<CustomerInsights />} />
                    <Route path="/business/sourcing" element={<Sourcing />} />
                    <Route path="/business/port" element={<CruiseTracking />} />
                    <Route path="/settings" element={<Settings />} />
                    <Route path="/park" element={<Navigate to="/business/commercial" replace />} />
                    <Route path="/customers" element={<Navigate to="/business/guests" replace />} />
                    <Route path="/cruise" element={<Navigate to="/business/port" replace />} />
                    <Route path="/iot" element={<Navigate to="/maintenance" replace />} />
                    <Route path="/park-360" element={<LegacyPark360 />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </Suspense>
              </RouteBoundary>
            </Layout>
          </PineconeProvider>
        </WebSocketProvider>
      </SettingsProvider>
    </ErrorBoundary>
  )
}

export default App
