import React from 'react'
import ReactDOM from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { Toaster } from 'react-hot-toast'
import App from './App.jsx'
// Cloudera's typeface, bundled rather than fetched from Google Fonts so the
// console renders correctly on Cloudera AI workspaces without internet access.
import '@fontsource-variable/plus-jakarta-sans'
import './index.css'

/**
 * Global query defaults. Pages that need to be fresher (the ops console, live
 * panels) say so per query; everything else should not be generating traffic.
 *
 *  - staleTime 30s: analytics are cached for 60s server-side (QUERY_CACHE_TTL_S),
 *    so refetching more often than this mostly re-reads the same rows.
 *  - no refetch on window focus: with a dozen queries per page, switching back to
 *    the tab fired a burst of requests for data that polling already keeps fresh.
 *  - one retry with backoff: a failing endpoint should show its error, not hold
 *    a spinner through three retries.
 *  - no polling in background tabs (react-query's default, stated for clarity).
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30 * 1000,
      gcTime: 10 * 60 * 1000,
      refetchOnWindowFocus: false,
      refetchIntervalInBackground: false,
      retry: 1,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10000),
    },
  },
})

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <App />
        <Toaster
          position="top-right"
          toastOptions={{
            duration: 4000,
            style: {
              background: '#ffffff',
              color: '#18181b',
              border: '1px solid #e4e4e7',
              fontSize: '13px',
            },
          }}
        />
      </BrowserRouter>
    </QueryClientProvider>
  </React.StrictMode>,
)