import { useQuery } from '@tanstack/react-query'
import { useSettings } from '../contexts/SettingsContext'
import { apiGet } from '../services/api'

export const OPS_OVERVIEW_KEY = ['ops', 'overview']

/**
 * The operations overview, shared by the console page and the shell's status
 * pill. One query key, so both read one cache entry and the server sees one
 * request per interval however many places show it.
 *
 * `refetchInterval` is per observer: the console polls at 15s while it is open;
 * the shell alone polls at 60s.
 */
export function useOpsOverview({ refetchInterval = 15000 } = {}) {
  const { settings } = useSettings()
  return useQuery({
    queryKey: OPS_OVERVIEW_KEY,
    queryFn: ({ signal }) => apiGet(settings, '/api/ops/overview', { signal, timeoutMs: 30000 }),
    refetchInterval,
    staleTime: 10000,
    enabled: !!settings?.application?.endpoint,
  })
}
