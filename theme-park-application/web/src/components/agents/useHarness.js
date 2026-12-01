import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { useSettings } from '../../contexts/SettingsContext'
import { apiFetch, apiGet } from '../../services/api'

/**
 * Data access for the agent harness console (/api/harness/*).
 *
 * Live state (status, pending approvals) polls every 10s; history (cycles,
 * decided approvals, audit trail) every 30s. Every mutation invalidates the
 * whole ['harness'] tree, because one decision moves numbers in several panels.
 */

export const HARNESS_KEY = ['harness']
const LIVE_MS = 10000
const HISTORY_MS = 30000

function useHarnessQuery(key, path, { refetchInterval = HISTORY_MS, enabled = true, staleTime = 5000 } = {}) {
  const { settings } = useSettings()
  return useQuery({
    queryKey: [...HARNESS_KEY, ...key],
    queryFn: ({ signal }) => apiGet(settings, path, { signal }),
    refetchInterval,
    staleTime,
    enabled: enabled && !!settings?.application?.endpoint,
  })
}

export const useHarnessStatus = () => useHarnessQuery(['status'], '/api/harness', { refetchInterval: LIVE_MS })
export const usePendingApprovals = () => useHarnessQuery(['approvals', 'pending'], '/api/harness/approvals?status=pending', { refetchInterval: LIVE_MS })
export const useAllApprovals = () => useHarnessQuery(['approvals', 'all'], '/api/harness/approvals')
export const useCycles = (limit = 20) => useHarnessQuery(['cycles', limit], `/api/harness/cycles?limit=${limit}`)

export function useEvents({ type = '', agentId = '', limit = 100 } = {}) {
  const qs = new URLSearchParams({ limit: String(limit) })
  if (type) qs.set('type', type)
  if (agentId) qs.set('agentId', agentId)
  return useHarnessQuery(['events', type, agentId, limit], `/api/harness/events?${qs}`)
}

/** A cycle or run never changes once finished; poll only while it is running. */
const whileRunning = (q) => (q.state.data?.status === 'running' ? 3000 : false)
export const useCycleDetail = (id) => useHarnessQuery(['cycle', id], `/api/harness/cycles/${encodeURIComponent(id || '')}`,
  { enabled: !!id, refetchInterval: whileRunning, staleTime: 15000 })
export const useRunDetail = (id) => useHarnessQuery(['run', id], `/api/harness/runs/${encodeURIComponent(id || '')}`,
  { enabled: !!id, refetchInterval: whileRunning, staleTime: 15000 })

// ---------------------------------------------------------------------------
// Operator identity, sent as `by` so the audit trail says who did what.
// Per-browser convenience only; the server defaults to "operator".
// ---------------------------------------------------------------------------

const OPERATOR_STORAGE = 'harness.operator'

function readOperator() {
  try { return window.localStorage.getItem(OPERATOR_STORAGE) || '' } catch { return '' }
}

export function useOperator() {
  const [operator, setOperatorState] = useState(readOperator)
  const setOperator = (v) => {
    setOperatorState(v)
    try { window.localStorage.setItem(OPERATOR_STORAGE, v) } catch { /* storage unavailable */ }
  }
  return [operator, setOperator]
}

/**
 * One harness mutation. `request(vars)` returns { path, method, body }. A 4xx
 * (e.g. 409 "Approval is already executed") becomes an error toast rather than
 * a thrown render error.
 */
export function useHarnessAction(request, { success, timeoutMs = 120000, onDone } = {}) {
  const { settings } = useSettings()
  const qc = useQueryClient()
  return useMutation({
    mutationFn: async (vars) => {
      const { path, method = 'POST', body = {} } = request(vars)
      const res = await apiFetch(settings, path, { method, body, timeoutMs })
      if (!res.ok) {
        const err = new Error(res.status ? `${res.error} (${res.status})` : res.error)
        err.status = res.status
        throw err
      }
      return res.data
    },
    onSuccess: (data, vars) => {
      const msg = typeof success === 'function' ? success(data, vars) : success
      if (msg) toast.success(msg)
      onDone?.(data, vars)
    },
    onError: (err) => toast.error(err.message),
    onSettled: () => qc.invalidateQueries({ queryKey: HARNESS_KEY }),
  })
}
