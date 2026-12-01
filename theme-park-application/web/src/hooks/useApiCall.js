import { useState, useCallback, useEffect } from 'react';
import { safeFetch, fetchWithRetry } from '../utils/safeFetch';

// Custom hook for resilient API calls
export function useApiCall(url, options = {}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const execute = useCallback(async (overrideOptions = {}) => {
    setLoading(true);
    setError(null);

    const finalOptions = { ...options, ...overrideOptions };
    const result = finalOptions.retry 
      ? await fetchWithRetry(url, finalOptions, finalOptions.maxRetries || 3)
      : await safeFetch(url, finalOptions);

    if (result.ok) {
      setData(result.data);
      setError(null);
    } else {
      setError(result.error);
      // Keep existing data on error if specified
      if (!finalOptions.clearOnError) {
        // Keep existing data
      } else {
        setData(null);
      }
    }

    setLoading(false);
    return result;
  }, [url, options]);

  const reset = useCallback(() => {
    setData(null);
    setError(null);
    setLoading(false);
  }, []);

  return { data, loading, error, execute, reset };
}

// Hook for periodic API calls with connection resilience
export function usePollingApi(url, interval = 30000, options = {}) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [isPolling, setIsPolling] = useState(true);

  const fetchData = useCallback(async () => {
    if (!isPolling) return;

    const result = await safeFetch(url, options);
    
    if (result.ok) {
      setData(result.data);
      setError(null);
    } else {
      setError(result.error);
      // Keep last known good data
    }
  }, [url, options, isPolling]);

  // Initial fetch
  useEffect(() => {
    fetchData();
  }, []);

  // Polling
  useEffect(() => {
    if (!isPolling) return;

    const intervalId = setInterval(fetchData, interval);
    return () => clearInterval(intervalId);
  }, [fetchData, interval, isPolling]);

  const pause = useCallback(() => setIsPolling(false), []);
  const resume = useCallback(() => setIsPolling(true), []);
  const refresh = useCallback(() => fetchData(), [fetchData]);

  return { data, error, isPolling, pause, resume, refresh };
}