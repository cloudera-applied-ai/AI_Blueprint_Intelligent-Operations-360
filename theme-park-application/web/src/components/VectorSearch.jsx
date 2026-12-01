import { useState } from 'react'
import { Search, Zap, User, TrendingUp, Loader2 } from 'lucide-react'
import { StatusDot } from './ops/ui'
import { usePinecone } from '../contexts/PineconeContext'

/**
 * Semantic search over the customer index (/api/vector/search). The server
 * indexes customer profiles only, so there is no record-type filter.
 */
export default function VectorSearch() {
  const { searchSimilarVisitors, isInitialized, error: vectorError } = usePinecone()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState([])
  const [isSearching, setIsSearching] = useState(false)
  const [searchError, setSearchError] = useState(null)

  const handleSearch = async (e) => {
    e.preventDefault()
    if (!query.trim() || !isInitialized) return

    setIsSearching(true)
    setSearchError(null)
    try {
      const searchResults = await searchSimilarVisitors(query, 10)
      setResults(searchResults.results || [])
    } catch (error) {
      console.error('Search failed:', error)
      setSearchError(error.message)
      setResults([])
    } finally {
      setIsSearching(false)
    }
  }

  const formatProfile = (result) => [
    result.visitorType && `type: ${result.visitorType}`,
    result.loyaltyTier && `tier: ${result.loyaltyTier}`,
    result.visits != null && `visits: ${result.visits}`,
    result.lifetimeValue != null && `LTV: $${Number(result.lifetimeValue).toLocaleString()}`,
  ].filter(Boolean).join(' · ')

  return (
    <section className="min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm">
      <header className="flex items-center justify-between gap-2 border-b border-slate-200 px-3 py-2">
        <h2 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-slate-600">
          <Zap className="h-3.5 w-3.5 text-brand-600" aria-hidden="true" />
          Vector search
        </h2>
        <span className="flex items-center gap-1.5 font-mono text-[10px] font-semibold">
          <StatusDot status={isInitialized ? 'ok' : 'off'} />
          <span className={isInitialized ? 'text-emerald-600' : 'text-slate-500'}>{isInitialized ? 'READY' : 'OFF'}</span>
        </span>
      </header>

      <div className="p-3">
        <p className="mb-3 text-xs text-slate-600">Find similar customers by describing them; profiles are matched by embedding similarity.</p>

        {!isInitialized && (
          <p className="mb-3 rounded border border-amber-400/30 bg-amber-400/10 px-2.5 py-2 text-xs text-amber-800">
            Vector search unavailable. {vectorError || 'The Application service has no Pinecone index configured.'}
          </p>
        )}

        <form onSubmit={handleSearch} className="flex gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" aria-hidden="true" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="e.g. thrill-seeking families"
              className="input-field py-1.5 pl-8"
              disabled={!isInitialized}
              aria-label="Describe a kind of visitor"
            />
          </div>
          <button
            type="submit"
            disabled={!query.trim() || isSearching || !isInitialized}
            className="btn-primary"
          >
            {isSearching ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
            Search
          </button>
        </form>

        {results.length > 0 && (
          <div className="mt-3">
            <p className="mb-1.5 flex items-center gap-1.5 text-[11px] text-slate-600">
              <TrendingUp className="h-3.5 w-3.5" aria-hidden="true" />
              {results.length} similar customers
            </p>

            <ul className="divide-y divide-slate-200 rounded-md border border-slate-200">
              {results.map((result) => (
                <li key={result.userId} className="px-3 py-2 hover:bg-slate-200/50">
                  <div className="flex items-center gap-2">
                    <User className="h-3.5 w-3.5 shrink-0 text-secondary-700" aria-hidden="true" />
                    <span className="truncate font-mono text-sm text-slate-900">{result.userId}</span>
                    <span className="ml-auto shrink-0 rounded border border-brand-500/30 bg-brand-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-brand-800">
                      {(result.score * 100).toFixed(1)}%
                    </span>
                  </div>

                  <p className="mt-0.5 font-mono text-[11px] text-slate-600">{formatProfile(result)}</p>

                  {Array.isArray(result.areas) && result.areas.length > 0 && (
                    <p className="mt-0.5 text-[11px] text-slate-500">Areas: {result.areas.join(', ')}</p>
                  )}

                  {result.summary && (
                    <p className="mt-1 text-xs text-slate-700">{result.summary}</p>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {searchError && (
          <p className="mt-3 rounded border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs text-red-700">Search failed: {searchError}</p>
        )}

        {results.length === 0 && query && !isSearching && !searchError && isInitialized && (
          <div className="mt-3 py-6 text-center">
            <Search className="mx-auto mb-2 h-5 w-5 text-slate-400" aria-hidden="true" />
            <p className="text-sm text-slate-600">No similar results for &ldquo;{query}&rdquo;</p>
            <p className="mt-1 text-xs text-slate-500">
              Try different keywords, or reindex customers if the index is empty
            </p>
          </div>
        )}
      </div>
    </section>
  )
}
