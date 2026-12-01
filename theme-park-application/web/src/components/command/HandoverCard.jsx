import { useState } from 'react'
import { Copy, FileText, RefreshCw } from 'lucide-react'
import toast from 'react-hot-toast'
import { useSettings } from '../../contexts/SettingsContext'
import { apiFetch } from '../../services/api'
import { Panel } from '../ops/ui'

/**
 * Shift handover: one press writes the note for the incoming shift from the
 * last few hours (POST /api/ops/handover). With an LLM chosen in Settings the
 * note is written by it; otherwise it is laid out from the same facts.
 */
export default function HandoverCard({ className = '' }) {
  const { settings } = useSettings()
  const [hours, setHours] = useState(8)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)

  const write = async () => {
    setBusy(true)
    setError(null)
    const res = await apiFetch(settings, '/api/ops/handover', { method: 'POST', body: { hours }, timeoutMs: 90000 })
    if (res.ok) setResult(res.data)
    else setError(res.error)
    setBusy(false)
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(result.note)
      toast.success('Handover copied')
    } catch {
      toast.error('Copy is not available in this browser')
    }
  }

  return (
    <Panel title="Shift handover" className={className} bodyClassName="space-y-2 p-3"
      right={result && (
        <button type="button" onClick={copy} className="inline-flex items-center gap-1 text-[11px] text-brand-600 hover:text-brand-700">
          <Copy className="h-3 w-3" aria-hidden="true" /> copy
        </button>
      )}>
      <div className="flex items-center gap-2">
        <label htmlFor="handover-hours" className="sr-only">Hours</label>
        <select id="handover-hours" value={hours} onChange={(e) => setHours(Number(e.target.value))} className="input-field w-auto py-1 text-xs">
          {[4, 8, 12, 24].map((h) => <option key={h} value={h}>Last {h} hours</option>)}
        </select>
        <button type="button" onClick={write} disabled={busy} className="btn-primary">
          {busy ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <FileText className="h-4 w-4" aria-hidden="true" />}
          {result ? 'Rewrite' : 'Write handover'}
        </button>
      </div>
      {error && <p className="rounded border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs text-red-700">{error}</p>}
      {result && (
        <>
          <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded border border-slate-200 bg-slate-50 p-2.5 font-sans text-xs leading-relaxed text-slate-800 scrollbar-thin">{result.note}</pre>
          <p className="text-[11px] text-slate-500">
            {result.source === 'llm' ? `Written by ${result.model}` : 'Laid out from the shift facts (no LLM chosen in Settings)'}
            {result.llmError ? `; the LLM failed: ${result.llmError}` : ''}
          </p>
        </>
      )}
      {!result && !error && <p className="text-xs text-slate-500">Domain status, incidents opened and resolved, what carries over, and maintenance falling due.</p>}
    </Panel>
  )
}
