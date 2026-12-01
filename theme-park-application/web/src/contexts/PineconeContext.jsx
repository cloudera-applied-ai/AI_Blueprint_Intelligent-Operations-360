import { createContext, useContext, useState, useCallback, useEffect } from 'react'
import { useSettings } from './SettingsContext'
import { apiFetch, apiGet, apiPost } from '../services/api'

/**
 * Vector search and customer-name resolution.
 *
 * Vector search is server-side (/api/vector/*). When PINECONE_API_KEY is unset
 * the server answers 503 and search is reported unavailable — there is no
 * fallback, because the predecessor's hash-based pseudo-embeddings returned
 * confident nonsense.
 *
 * Name resolution reads the customer record (/api/customers/search) and does
 * not depend on vector search being available.
 */

const PineconeContext = createContext()

const userNameCache = new Map()
const pendingRequests = new Map() // Prevent duplicate concurrent requests

const MAX_CACHE_SIZE = 1000
const CACHE_CLEANUP_INTERVAL = 300000 // 5 minutes
const NAME_BATCH_SIZE = 5

export function PineconeProvider({ children }) {
  const { settings } = useSettings()
  const [isInitialized, setIsInitialized] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState(null)
  const [indexStatus, setIndexStatus] = useState(null)

  const initializePinecone = useCallback(async () => {
    if (!settings?.application?.endpoint) return false
    setIsLoading(true)
    setError(null)

    const res = await apiFetch(settings, '/api/vector/status')
    const available = res.ok && res.data?.available === true
    setIndexStatus(res.data)
    setIsInitialized(available)
    if (!available) {
      setError(res.ok
        ? 'The Application service has no Pinecone index configured (PINECONE_API_KEY unset).'
        : res.error)
    }
    setIsLoading(false)
    return available
  }, [settings])

  const clearUserNameCache = useCallback(() => {
    userNameCache.clear()
    pendingRequests.clear()
  }, [])

  const cleanupCache = useCallback(() => {
    if (userNameCache.size > MAX_CACHE_SIZE) {
      const entries = Array.from(userNameCache.entries())
      const toDelete = entries.slice(0, entries.length - MAX_CACHE_SIZE + 100) // Keep some buffer
      toDelete.forEach(([key]) => userNameCache.delete(key))
    }
  }, [])

  useEffect(() => {
    initializePinecone()
  }, [initializePinecone])

  useEffect(() => {
    const cleanupInterval = setInterval(cleanupCache, CACHE_CLEANUP_INTERVAL)
    return () => {
      clearInterval(cleanupInterval)
      clearUserNameCache()
    }
  }, [cleanupCache, clearUserNameCache])

  /** Returns `{ query, results: [{ userId, score, visitorType, loyaltyTier, visits, lifetimeValue, areas, summary }] }`. */
  const searchSimilarVisitors = useCallback(async (query, limit = 10, filter = null) => {
    return apiPost(settings, '/api/vector/search', { query, topK: limit, ...(filter ? { filter } : {}) })
  }, [settings])

  const resolveOne = useCallback(async (userId) => {
    try {
      const { customers = [] } = await apiGet(settings, `/api/customers/search?q=${encodeURIComponent(userId)}&pageSize=5`)
      const match = customers.find((c) => c.userId === userId)
      const name = match ? [match.firstName, match.lastName].filter(Boolean).join(' ') : ''
      return name || userId
    } catch (err) {
      console.warn(`Name lookup failed for ${userId}:`, err)
      return userId
    }
  }, [settings])

  const batchResolveUserNames = useCallback(async (userIds) => {
    if (!userIds.length) return {}

    const results = {}
    const uncached = []
    userIds.forEach((id) => {
      if (userNameCache.has(id)) results[id] = userNameCache.get(id)
      else uncached.push(id)
    })

    for (let i = 0; i < uncached.length; i += NAME_BATCH_SIZE) {
      const batch = uncached.slice(i, i + NAME_BATCH_SIZE)
      const names = await Promise.all(batch.map(resolveOne))
      batch.forEach((id, j) => {
        results[id] = names[j]
        userNameCache.set(id, names[j])
      })
    }
    return results
  }, [resolveOne])

  const resolveUserName = useCallback(async (userId) => {
    if (!userId) return userId

    if (userNameCache.has(userId)) {
      return userNameCache.get(userId)
    }

    if (pendingRequests.has(userId)) {
      return pendingRequests.get(userId)
    }

    const resolutionPromise = (async () => {
      try {
        const results = await batchResolveUserNames([userId])
        return results[userId] || userId
      } finally {
        pendingRequests.delete(userId)
      }
    })()

    pendingRequests.set(userId, resolutionPromise)
    return resolutionPromise
  }, [batchResolveUserNames])

  const value = {
    isInitialized,
    isLoading,
    error,
    indexStatus,
    initializePinecone,
    searchSimilarVisitors,
    batchResolveUserNames,
    resolveUserName,
    clearUserNameCache,
  }

  return (
    <PineconeContext.Provider value={value}>
      {children}
    </PineconeContext.Provider>
  )
}

export function usePinecone() {
  const context = useContext(PineconeContext)
  if (context === undefined) {
    throw new Error('usePinecone must be used within a PineconeProvider')
  }
  return context
}
