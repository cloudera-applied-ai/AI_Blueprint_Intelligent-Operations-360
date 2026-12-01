import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { useSettings } from '../../contexts/SettingsContext'
import { apiFetch, apiGet } from '../../services/api'
import { useOperator } from '../agents/useHarness'

/**
 * Data access for incidents (/api/incidents). The list polls every 10 seconds;
 * every change invalidates the ['incidents'] tree and the Command Center, since
 * one acknowledgement moves numbers in both.
 */

export const INCIDENTS_KEY = ['incidents']

export function useIncidents({ status = 'active', domain = null, limit = 200, refetchInterval = 10000 } = {}) {
  const { settings } = useSettings()
  const qs = new URLSearchParams({ limit: String(limit) })
  if (status) qs.set('status', status)
  if (domain) qs.set('domain', domain)
  return useQuery({
    queryKey: [...INCIDENTS_KEY, status || 'all', domain || 'all', limit],
    queryFn: ({ signal }) => apiGet(settings, `/api/incidents?${qs}`, { signal, timeoutMs: 30000 }),
    refetchInterval,
    staleTime: 5000,
    enabled: Boolean(settings?.application?.endpoint),
  })
}

export function usePlaybooks() {
  const { settings } = useSettings()
  return useQuery({
    queryKey: ['playbooks'],
    queryFn: ({ signal }) => apiGet(settings, '/api/playbooks', { signal }),
    staleTime: 5 * 60_000,
    enabled: Boolean(settings?.application?.endpoint),
  })
}

/**
 * One incident change. `request(vars)` returns { path, body }. The operator's
 * name goes with every change, for the timeline.
 */
export function useIncidentAction(request, { success, onDone } = {}) {
  const { settings } = useSettings()
  const qc = useQueryClient()
  const [operator] = useOperator()
  return useMutation({
    mutationFn: async (vars) => {
      const { path, body = {} } = request(vars)
      const res = await apiFetch(settings, path, { method: 'POST', body: { by: operator || undefined, ...body }, timeoutMs: 60000 })
      if (!res.ok) throw Object.assign(new Error(res.error || 'Request failed'), { data: res.data, status: res.status })
      return res.data
    },
    onSuccess: (data, vars) => {
      if (success) toast.success(typeof success === 'function' ? success(data, vars) : success)
      qc.invalidateQueries({ queryKey: INCIDENTS_KEY })
      qc.invalidateQueries({ queryKey: ['command-center'] })
      if (onDone) onDone(data, vars)
    },
    onError: (err) => {
      if (err.data?.needsConfirm) return
      toast.error(err.message)
    },
  })
}

export const SLA_TEXT = (m) => (m == null ? '-' : m < 60 ? `${Math.round(m)}m` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`)
