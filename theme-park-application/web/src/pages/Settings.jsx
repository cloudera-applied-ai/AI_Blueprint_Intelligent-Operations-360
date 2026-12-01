import { useState, useEffect, useCallback } from 'react'
import { useForm } from 'react-hook-form'
import { useQueryClient } from '@tanstack/react-query'
import {
  Save,
  RefreshCw,
  Lock,
  TestTube,
  RotateCcw,
  AlertTriangle,
  Info,
} from 'lucide-react'
import { useSettings } from '../contexts/SettingsContext'
import { useWebSocket } from '../contexts/WebSocketContext'
import { apiFetch } from '../services/api'
import { Panel, StatusDot, StatusPill, fmt } from '../components/ops/ui'
import toast from 'react-hot-toast'
import { ClouderaConnectorsPanel } from '../components/platform/ClouderaConnectors'

/**
 * Settings.
 *
 * The deployment is set up here: the generator and its tokens and the LLM are
 * entered on this page and saved on the server (in the project). The Cloudera
 * data services are shown as connectors with their live figures. The vector
 * index and notification channels remain environment variables on the
 * Application service. The browser itself owns a couple of display
 * preferences and the simulation reset (a generator control-plane call).
 */
export default function Settings() {
  return (
    <div className="space-y-3 text-slate-800">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg font-semibold tracking-tight text-slate-950">Settings</h1>
        <p className="flex items-center gap-1.5 font-mono text-[11px] text-slate-600">
          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
          saved on the Application server · secrets are never shown again
        </p>
      </div>

      <div className="grid grid-cols-1 items-start gap-3 xl:grid-cols-3">
        <ClouderaConnectorsPanel className="xl:col-span-3" />
        <DeploymentSettings className="xl:col-span-2" />
        <LLMSettings />
        <EndpointSettings className="xl:col-span-2" />
        <VectorSettings />
        <NotificationSettings />
        <SimulationSettings />
        <UISettings className="xl:col-span-2" />
      </div>
    </div>
  )
}

/* ---------- shared bits ---------- */

function RefreshButton({ onClick, busy, label = 'Refresh' }) {
  return (
    <button type="button" onClick={onClick} disabled={busy} aria-label={label} title={label}
      className="rounded border border-slate-300 p-1 text-slate-700 hover:bg-slate-200 disabled:opacity-50">
      <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
    </button>
  )
}

/** A label/value list, the console's ServicesTable shape. */
function KV({ rows }) {
  return (
    <dl className="divide-y divide-slate-200 text-xs">
      {rows.filter(Boolean).map(([k, v, status]) => (
        <div key={k} className="flex items-center gap-3 px-3 py-1.5">
          <dt className="flex w-32 shrink-0 items-center gap-2 text-slate-600">
            {status !== undefined && <StatusDot status={status} />}
            {k}
          </dt>
          <dd className="min-w-0 flex-1 truncate font-mono text-slate-800" title={typeof v === 'string' ? v : undefined}>{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Note({ children, tone = 'muted' }) {
  const tones = {
    muted: 'border-slate-200 bg-slate-50/40 text-slate-600',
    warn: 'border-amber-400/30 bg-amber-400/10 text-amber-800',
    crit: 'border-red-500/30 bg-red-500/10 text-red-700',
  }
  const Icon = tone === 'muted' ? Info : AlertTriangle
  return (
    <p className={`flex items-start gap-2 rounded border px-2.5 py-2 text-xs leading-relaxed ${tones[tone]}`}>
      <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}

const Env = ({ children }) => <code className="rounded bg-slate-200 px-1 py-px font-mono text-[11px] text-slate-800">{children}</code>

/** Fetch one status endpoint on mount and on demand. */
function useStatus(path) {
  const { settings } = useSettings()
  const [state, setState] = useState({ loading: true, data: null, error: null })
  const load = useCallback(async () => {
    setState((s) => ({ ...s, loading: true }))
    const res = await apiFetch(settings, path)
    setState({ loading: false, data: res.ok ? res.data : null, error: res.ok ? null : res.error })
  }, [settings, path])
  useEffect(() => { load() }, [load])
  return { ...state, reload: load }
}

/* ---------- deployment settings ---------- */

const GROUPS = [
  ['generator', 'Data generator'],
  ['agents', 'Agents'],
]

/**
 * What the server needs, entered once here. The server saves it in the
 * project; secrets are sent once and only their last four characters come back.
 */
function DeploymentSettings({ className }) {
  const { settings } = useSettings()
  const saved = useStatus('/api/settings/deployment')
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState(null)
  const [checks, setChecks] = useState(null)

  useEffect(() => {
    if (!saved.data) return
    setForm(Object.fromEntries(saved.data.fields.map((f) => [f.key, f.secret ? '' : f.value])))
  }, [saved.data])

  const fields = saved.data?.fields || []
  const original = Object.fromEntries(fields.map((f) => [f.key, f.secret ? '' : f.value]))
  const dirty = form && fields.some((f) => form[f.key] !== original[f.key])

  const save = async (e) => {
    e.preventDefault()
    setBusy('save')
    setError(null)
    const values = Object.fromEntries(fields.filter((f) => form[f.key] !== original[f.key]).map((f) => [f.key, form[f.key]]))
    const res = await apiFetch(settings, '/api/settings/deployment', { method: 'PUT', body: { values } })
    if (res.ok) {
      toast.success('Settings saved')
      setChecks(null)
      saved.reload()
    } else {
      setError(res.error)
    }
    setBusy(null)
  }

  const check = async () => {
    setBusy('check')
    setChecks(null)
    const res = await apiFetch(settings, '/api/settings/deployment/check', { method: 'POST', body: {}, timeoutMs: 90000 })
    setChecks(res.ok ? res.data : { error: res.error })
    setBusy(null)
  }

  const missing = saved.data?.missing || []
  const status = saved.error ? 'crit' : !saved.data ? 'off' : missing.length ? 'warn' : 'ok'

  return (
    <Panel title="Data generator" className={className} bodyClassName=""
      right={<div className="flex items-center gap-2"><StatusPill status={status} /><RefreshButton onClick={saved.reload} busy={saved.loading} label="Reload settings" /></div>}>
      <div className="space-y-3 p-3">
        {saved.error && <Note tone="crit">Settings unavailable: {saved.error}</Note>}
        {saved.data?.error && <Note tone="warn">Saved settings unreadable: {saved.data.error}</Note>}
        {missing.length > 0 && (
          <Note tone="warn">Still to enter: {missing.map((k) => fields.find((f) => f.key === k)?.label || k).join(', ')}.</Note>
        )}

        {form && (
          <form onSubmit={save} className="space-y-4">
            <div className="grid grid-cols-1 gap-x-6 gap-y-4 md:grid-cols-2">
              {GROUPS.map(([group, title]) => {
                const inGroup = fields.filter((f) => f.group === group)
                if (!inGroup.length) return null
                return (
                  <fieldset key={group} className="min-w-0 space-y-2.5">
                    <legend className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{title}</legend>
                    {inGroup.map((f) => (
                      <SettingInput key={f.key} field={f} value={form[f.key]}
                        onChange={(v) => setForm((cur) => ({ ...cur, [f.key]: v }))} />
                    ))}
                  </fieldset>
                )
              })}
            </div>

            {error && <Note tone="crit">{error}</Note>}
            {checks && (checks.error ? <Note tone="crit">Check failed: {checks.error}</Note> : (
              <ul className="divide-y divide-slate-200 rounded border border-slate-200 text-xs">
                <TestRow label="Generator app token" result={asResult(checks.generator)} />
                <TestRow label="Generator ingest token" result={asResult(checks.ingest)} />
                <TestRow label="Analytics data" result={asResult(checks.analytics)} />
              </ul>
            ))}

            <div className="flex flex-wrap items-center gap-2">
              <button type="submit" className="btn-primary" disabled={!dirty || !!busy}>
                {busy === 'save' ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
                Save settings
              </button>
              <button type="button" onClick={check} disabled={!!busy || dirty} className="btn-secondary"
                title={dirty ? 'Save first: the check uses the saved settings' : undefined}>
                {busy === 'check' ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <TestTube className="h-4 w-4" aria-hidden="true" />}
                Check connection
              </button>
            </div>
          </form>
        )}

        <Note>
          Saved on the Application server in the project. The app token drives the live views and agent actions;
          the ingest token reads the data behind every analytics view.
        </Note>
      </div>
    </Panel>
  )
}

const asResult = (r) => r && (r.ok ? { success: true, message: `${r.detail} (${fmt.num(r.ms)} ms)` } : { success: false, error: r.error })

function SettingInput({ field: f, value, onChange }) {
  const id = `setting-${f.key}`
  const note = [
    f.help,
    f.secret && f.set ? `Saved${f.hint ? ` (${f.hint})` : ''}; leave blank to keep it.` : null,
    f.source === 'environment' ? 'Currently from an environment variable.' : null,
  ].filter(Boolean).join(' ')

  if (f.kind === 'bool') {
    const on = (value || f.default) === 'true'
    return (
      <div>
        <label htmlFor={id} className="flex items-center gap-2 text-sm text-slate-800">
          <input id={id} type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? 'true' : 'false')}
            className="h-4 w-4 rounded border-slate-400 bg-white text-brand-500 focus:ring-brand-500 focus:ring-offset-0" />
          {f.label}
        </label>
        <p className="mt-1 text-[11px] text-slate-500">{note}</p>
      </div>
    )
  }

  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-slate-700">
        {f.label}{f.required && <span className="text-amber-700" aria-hidden="true"> *</span>}
      </label>
      {f.choices ? (
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)} className="input-field py-1.5">
          {f.choices.map((c) => <option key={c} value={c}>{c || 'default'}</option>)}
        </select>
      ) : (
        <input id={id} type={f.secret ? 'password' : f.kind === 'url' ? 'url' : 'text'} autoComplete="off"
          value={value} onChange={(e) => onChange(e.target.value)}
          placeholder={f.secret ? (f.set ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : 'required') : f.default || ''}
          className="input-field py-1.5 font-mono" />
      )}
      <p className="mt-1 text-[11px] text-slate-500">{note}</p>
    </div>
  )
}

/* ---------- service endpoints ---------- */

function EndpointSettings({ className }) {
  const { settings } = useSettings()
  const { isConnected, connectionStatus } = useWebSocket()
  const health = useStatus('/health')
  const h = health.data
  const appStatus = health.error ? 'crit' : h ? (h.status === 'healthy' ? 'ok' : 'warn') : 'off'
  const gen = h?.generator

  return (
    <Panel title="Service endpoints" className={className} bodyClassName=""
      right={<div className="flex items-center gap-2"><StatusPill status={appStatus} /><RefreshButton onClick={health.reload} busy={health.loading} label="Re-check services" /></div>}>
      <KV rows={[
        ['Application', settings.application?.endpoint || 'not configured', appStatus],
        ['Data Generator', settings.dataGenerator?.endpoint || 'not configured',
          gen ? (gen.reachable ? 'ok' : 'crit') : 'off'],
        ['Live WebSocket', settings.dataGenerator?.websocketUrl || 'not configured', isConnected ? 'ok' : 'warn'],
        ['Feed status', isConnected ? 'connected' : (connectionStatus || 'disconnected')],
        ['Data warehouse', h?.queryEngine ? (h.queryEngine.ready ? 'connected' : 'not ready') : null,
          h?.queryEngine ? (h.queryEngine.ready ? 'ok' : 'crit') : undefined],
        ['Simulation', gen ? (gen.reachable ? (gen.simulation?.running ? 'running' : 'stopped') : 'generator unreachable') : null,
          gen ? (gen.simulation?.running ? 'ok' : 'warn') : undefined],
      ]} />
      <div className="border-t border-slate-200 p-3">
        {health.error && <div className="mb-2"><Note tone="crit">Health check failed: {health.error}</Note></div>}
        <Note>
          Endpoints come from the deployment, not this browser: <Env>VITE_BACKEND_URL</Env> and{' '}
          <Env>VITE_APPLICATION_URL</Env> at build time, otherwise the page origin. The Application
          proxies <Env>/api/live</Env>, <Env>/api/control</Env> and <Env>/ws</Env> to the Data Generator
          and adds its token there.
        </Note>
      </div>
    </Panel>
  )
}

/* ---------- LLM ---------- */

const PROVIDER_HELP = {
  cloudera: 'The inference endpoint\u2019s OpenAI-compatible base URL, ending in /v1, and the model id it serves (Model Endpoints > the endpoint\u2019s details).',
  mistral: 'An API key from console.mistral.ai (API Keys). The base URL and models default to Mistral\u2019s own.',
}

/**
 * The LLM is chosen here, not on the deployment: the server saves it to a file
 * in the project and switches over without a restart. API keys are sent once
 * and never come back; the server only says whether one is saved.
 */
function LLMSettings() {
  const { settings } = useSettings()
  const ai = useStatus('/api/ai/status')
  const saved = useStatus('/api/ai/settings')
  const s = ai.data
  const status = ai.error ? 'crit' : s ? (s.configured ? 'ok' : 'off') : 'off'

  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(null)
  const [result, setResult] = useState(null)

  // Start the form from what the server has saved, with the key fields empty.
  useEffect(() => {
    if (!saved.data) return
    const f = { provider: saved.data.provider }
    for (const [p, v] of Object.entries(saved.data.providers)) {
      f[p] = { apiKey: '', clearApiKey: false, baseUrl: v.baseUrl, model: v.model, embeddingModel: v.embeddingModel }
    }
    setForm(f)
  }, [saved.data])

  const set = (provider, field, value) =>
    setForm((f) => ({ ...f, [provider]: { ...f[provider], [field]: value } }))

  const send = async (kind) => {
    setBusy(kind)
    setResult(null)
    const body = { provider: form.provider }
    if (form.provider !== 'none') body[form.provider] = form[form.provider]
    if (kind === 'test') {
      const res = await apiFetch(settings, '/api/ai/settings/test', { method: 'POST', body, timeoutMs: 30000 })
      setResult(res.ok ? res.data : { ok: false, error: res.error })
    } else {
      const res = await apiFetch(settings, '/api/ai/settings', { method: 'PUT', body })
      if (res.ok) {
        toast.success(form.provider === 'none' ? 'LLM switched off' : 'LLM settings saved')
        saved.reload()
        ai.reload()
      } else {
        setResult({ ok: false, error: res.error })
      }
    }
    setBusy(null)
  }

  const p = form?.provider
  const meta = p && p !== 'none' ? saved.data?.providers[p] : null
  const own = meta ? form[p] : null

  return (
    <Panel title="LLM · Application service" bodyClassName=""
      right={<div className="flex items-center gap-2"><StatusPill status={status} /><RefreshButton onClick={() => { ai.reload(); saved.reload() }} busy={ai.loading || saved.loading} label="Check server LLM" /></div>}>
      <KV rows={[
        ['Provider', s ? (s.providerLabel || 'off') : null],
        ['Model', s?.model],
        ['Endpoint', s?.endpoint],
        ['Calls', s ? `${fmt.num(s.calls)} · ${fmt.num(s.errors)} errors` : null],
        ['Tokens in / out', s && s.tokensIn != null ? `${fmt.num(s.tokensIn)} / ${fmt.num(s.tokensOut)}` : null],
      ]} />

      <div className="space-y-3 border-t border-slate-200 p-3">
        {(ai.error || saved.error) && <Note tone="crit">Status unavailable: {ai.error || saved.error}</Note>}
        {saved.data?.error && <Note tone="warn">Saved settings unreadable: {saved.data.error}</Note>}

        {form && (
          <form onSubmit={(e) => { e.preventDefault(); send('save') }} className="space-y-3">
            <Field id="llm-provider" label="Provider">
              <select id="llm-provider" value={p} onChange={(e) => { setForm((f) => ({ ...f, provider: e.target.value })); setResult(null) }}
                className="input-field py-1.5">
                <option value="none">Off (agents use rule playbooks)</option>
                {Object.entries(saved.data.providers).map(([key, v]) => (
                  <option key={key} value={key}>{v.label}</option>
                ))}
              </select>
            </Field>

            {meta && (
              <>
                <p className="text-[11px] leading-relaxed text-slate-500">{PROVIDER_HELP[p]}</p>
                <Field id="llm-key" label="API key"
                  hint={meta.apiKeySet && !own.clearApiKey ? `Saved${meta.apiKeyHint ? ` (${meta.apiKeyHint})` : ''}. Leave blank to keep it.` : null}>
                  <input id="llm-key" type="password" autoComplete="off" value={own.apiKey}
                    onChange={(e) => set(p, 'apiKey', e.target.value)}
                    placeholder={meta.apiKeySet && !own.clearApiKey ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' : 'required'}
                    className="input-field py-1.5 font-mono" />
                </Field>
                <Field id="llm-url" label="Base URL" hint={meta.defaults.baseUrl ? 'Blank uses the default.' : null}>
                  <input id="llm-url" type="url" value={own.baseUrl} onChange={(e) => set(p, 'baseUrl', e.target.value)}
                    placeholder={meta.defaults.baseUrl || 'https://.../v1'} className="input-field py-1.5 font-mono" />
                </Field>
                <Field id="llm-model" label="Model">
                  <input id="llm-model" list="llm-models" value={own.model} onChange={(e) => set(p, 'model', e.target.value)}
                    placeholder={meta.defaults.model || 'e.g. meta/llama-3.1-8b-instruct'} className="input-field py-1.5 font-mono" />
                  <datalist id="llm-models">
                    {meta.models.map((m) => <option key={m} value={m} />)}
                  </datalist>
                </Field>
                <Field id="llm-embed" label="Embedding model" hint="Optional; only vector search uses it.">
                  <input id="llm-embed" value={own.embeddingModel} onChange={(e) => set(p, 'embeddingModel', e.target.value)}
                    placeholder={meta.defaults.embeddingModel || 'none'} className="input-field py-1.5 font-mono" />
                </Field>
                {meta.apiKeySet && (
                  <label className="flex items-center gap-2 text-xs text-slate-600">
                    <input type="checkbox" checked={own.clearApiKey} onChange={(e) => set(p, 'clearApiKey', e.target.checked)}
                      className="h-3.5 w-3.5 rounded border-slate-400 bg-white text-brand-500 focus:ring-0" />
                    Remove the saved key
                  </label>
                )}
              </>
            )}

            {result && (result.ok ? (
              <Note>{result.provider} answered in {fmt.num(result.latencyMs)} ms with {result.model}: &ldquo;{result.reply}&rdquo;</Note>
            ) : (
              <Note tone="crit">{result.error}</Note>
            ))}

            <div className="flex flex-wrap gap-2">
              <button type="submit" className="btn-primary" disabled={!!busy}>
                {busy === 'save' ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Save className="h-4 w-4" aria-hidden="true" />}
                Save
              </button>
              {meta && (
                <button type="button" onClick={() => send('test')} disabled={!!busy} className="btn-secondary">
                  {busy === 'test' ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <TestTube className="h-4 w-4" aria-hidden="true" />}
                  Test connection
                </button>
              )}
            </div>
          </form>
        )}

        <Note>
          Saved on the Application server (in the project) and used by chat, insights and agents. Keys are never
          sent back to the browser.
        </Note>
      </div>
    </Panel>
  )
}

function Field({ id, label, hint, children }) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-xs font-medium text-slate-700">{label}</label>
      {children}
      {hint && <p className="mt-1 text-[11px] text-slate-500">{hint}</p>}
    </div>
  )
}

/* ---------- vector search ---------- */

function VectorSettings() {
  const { settings } = useSettings()
  const vec = useStatus('/api/vector/status')
  const v = vec.data
  const status = vec.error ? 'crit' : v?.available ? 'ok' : 'off'
  const [testing, setTesting] = useState(false)
  const [testResults, setTestResults] = useState(null)

  // A search embeds the query, so it exercises the embedding model too. Both
  // checks are reads.
  const runTest = async () => {
    setTesting(true)
    setTestResults(null)
    const results = { searchTest: null, userResolution: null }

    if (v?.available) {
      const search = await apiFetch(settings, '/api/vector/search', { method: 'POST', body: { query: 'test search', topK: 5 } })
      results.searchTest = search.ok
        ? { success: true, data: search.data, message: `${search.data.results?.length || 0} results for "test search"` }
        : { success: false, error: `Search failed: ${search.error}` }
    }

    const movements = await apiFetch(settings, '/api/live/movements?minutes=5&limit=10')
    if (movements.ok) {
      const userIds = [...new Set((movements.data || []).map(m => m.userId))].slice(0, 3)
      results.userResolution = userIds.length > 0
        ? { success: true, message: `${userIds.length} recent visitors: ${userIds.join(', ')}` }
        : { success: false, error: 'No user movements in the last 5 minutes' }
    } else {
      results.userResolution = { success: false, error: movements.error }
    }

    setTestResults(results)
    if (v?.available) toast.success('Vector search test completed')
    else toast.error('Vector search unavailable')
    setTesting(false)
  }

  return (
    <Panel title="Vector search · Pinecone" bodyClassName=""
      right={<div className="flex items-center gap-2"><StatusPill status={status} /><RefreshButton onClick={vec.reload} busy={vec.loading} label="Re-check vector index" /></div>}>
      <KV rows={[
        ['Index', v?.indexName],
        ['Dimension', v?.dimension != null ? fmt.num(v.dimension) : null],
        ['Vectors', v?.index?.vectorCount != null ? fmt.num(v.index.vectorCount) : (v ? (v.available ? '0' : 'unavailable') : null)],
        ['Queries', v ? `${fmt.num(v.queries)} · ${fmt.num(v.errors)} errors` : null],
        ['Upserts', v ? fmt.num(v.upserts) : null],
      ]} />
      <div className="space-y-2 border-t border-slate-200 p-3">
        {vec.error ? (
          <Note tone="crit">Status unavailable: {vec.error}</Note>
        ) : v && !v.available ? (
          <Note tone="warn">Unavailable: set <Env>PINECONE_API_KEY</Env> on the Application service. There is no fallback index.</Note>
        ) : null}

        <button type="button" onClick={runTest} disabled={testing} className="btn-secondary w-full sm:w-auto">
          {testing ? <RefreshCw className="h-4 w-4 animate-spin" aria-hidden="true" /> : <TestTube className="h-4 w-4" aria-hidden="true" />}
          {testing ? 'Testing…' : 'Test search and name resolution'}
        </button>

        {testResults && (
          <ul className="divide-y divide-slate-200 rounded border border-slate-200 text-xs">
            <TestRow label="Vector search" result={testResults.searchTest} skipped="Skipped: index unavailable" />
            <TestRow label="User resolution" result={testResults.userResolution} />
          </ul>
        )}

        {testResults?.searchTest?.data && (
          <details className="rounded border border-slate-200 bg-slate-50/40 text-xs">
            <summary className="cursor-pointer px-2.5 py-1.5 text-slate-600 hover:text-slate-800">Raw search results</summary>
            <pre className="max-h-40 overflow-auto border-t border-slate-200 p-2 font-mono text-[11px] text-slate-700 scrollbar-thin">
              {JSON.stringify(testResults.searchTest.data, null, 2)}
            </pre>
          </details>
        )}
      </div>
    </Panel>
  )
}

function TestRow({ label, result, skipped = 'Not tested' }) {
  const status = result ? (result.success ? 'ok' : 'crit') : 'off'
  return (
    <li className="flex items-start gap-2 px-2.5 py-1.5">
      <span className="mt-0.5"><StatusDot status={status} /></span>
      <span className="w-28 shrink-0 text-slate-700">{label}</span>
      <span className={`min-w-0 flex-1 break-words font-mono text-[11px] ${result ? (result.success ? 'text-emerald-700' : 'text-red-700') : 'text-slate-500'}`}>
        {result ? (result.success ? result.message : result.error) : skipped}
      </span>
    </li>
  )
}

/* ---------- notifications ---------- */

/**
 * Agent notifications are configured on the Application service through
 * SLACK_BOT_TOKEN + SLACK_CHANNEL and SMTP_URL + EMAIL_TO; there is no API to
 * change them at runtime. This shows what the server reports.
 */
function NotificationSettings() {
  const stats = useStatus('/api/stats')
  const n = stats.data?.notifications || null

  const channels = [
    { key: 'slack', name: 'Slack', enabled: n?.slack, sent: n?.slackSent, env: ['SLACK_BOT_TOKEN', 'SLACK_CHANNEL'] },
    { key: 'email', name: 'Email', enabled: n?.email, sent: n?.emailSent, env: ['SMTP_URL', 'EMAIL_TO'] },
  ]
  const any = channels.some((c) => c.enabled)

  return (
    <Panel title="Agent notifications" bodyClassName=""
      right={<div className="flex items-center gap-2"><StatusPill status={stats.error ? 'crit' : any ? 'ok' : 'off'} /><RefreshButton onClick={stats.reload} busy={stats.loading} label="Refresh notification status" /></div>}>
      <ul className="divide-y divide-slate-200 text-xs">
        {channels.map((c) => (
          <li key={c.key} className="flex items-center gap-3 px-3 py-2">
            <StatusDot status={n ? (c.enabled ? 'ok' : 'off') : 'off'} />
            <span className="w-14 shrink-0 text-slate-800">{c.name}</span>
            <span className="min-w-0 flex-1 truncate font-mono text-slate-600">
              {!n ? '—' : c.enabled ? `${fmt.num(c.sent || 0)} sent since start` : <>set {c.env[0]} + {c.env[1]}</>}
            </span>
            <span className={`font-mono text-[10px] font-semibold ${c.enabled ? 'text-emerald-600' : 'text-slate-500'}`}>{c.enabled ? 'ON' : 'OFF'}</span>
          </li>
        ))}
      </ul>
      <div className="space-y-2 border-t border-slate-200 p-3">
        {stats.error && <Note tone="crit">Notification status unavailable: {stats.error}</Note>}
        {n?.errors > 0 && <Note tone="warn">{fmt.num(n.errors)} notification(s) failed to send; see the Application service logs.</Note>}
        <Note>
          Agents send HIGH and CRITICAL findings to enabled channels. Channels are environment variables on the
          Application service and cannot be changed from the browser.
        </Note>
      </div>
    </Panel>
  )
}

/* ---------- simulation ---------- */

/**
 * Simulation controls. Resetting is the generator's control plane
 * (/api/control/simulation/reset), which clears live state and keeps history.
 * Regenerating the dataset is a generator CLI job (`npm run generate`), not an
 * API, so it is not offered here.
 */
function SimulationSettings() {
  const { settings } = useSettings()
  const queryClient = useQueryClient()
  const [stats, setStats] = useState(null)
  const [loading, setLoading] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [isResetting, setIsResetting] = useState(false)

  const fetchStats = useCallback(async () => {
    setLoading(true)
    const [customers, live, vector] = await Promise.all([
      apiFetch(settings, '/api/customers?pageSize=1'),
      apiFetch(settings, '/api/live/state'),
      apiFetch(settings, '/api/vector/status'),
    ])
    setStats({
      totalUsers: customers.ok ? customers.data.total : null,
      activeVisitors: live.ok ? live.data.activeVisitors : null,
      revenueToday: live.ok ? live.data.revenueToday : null,
      vectorCount: vector.ok && vector.data.available ? vector.data.index?.vectorCount ?? 0 : null,
    })
    setLoading(false)
  }, [settings])

  useEffect(() => {
    fetchStats()
  }, [fetchStats])

  const handleResetSimulation = async () => {
    setConfirming(false)
    setIsResetting(true)
    const result = await apiFetch(settings, '/api/control/simulation/reset', { method: 'POST' })
    if (result.ok) {
      toast.success('Simulation reset; history preserved')
      // Invalidate all cached data and refresh stats
      queryClient.invalidateQueries()
      await fetchStats()
    } else {
      console.error('Error resetting simulation:', result.error)
      toast.error(`Failed to reset simulation: ${result.error}`)
    }
    setIsResetting(false)
  }

  const canReset = !!settings?.dataGenerator?.endpoint

  return (
    <Panel title="Simulation" bodyClassName=""
      right={<RefreshButton onClick={fetchStats} busy={loading} label="Refresh dataset figures" />}>
      <div className="grid grid-cols-2 divide-x divide-y divide-slate-200 border-b border-slate-200">
        <Figure label="Customers" value={stats ? fmt.num(stats.totalUsers) : '—'} />
        <Figure label="Active visitors" value={stats ? fmt.num(stats.activeVisitors) : '—'} />
        <Figure label="Revenue today" value={stats ? fmt.money(stats.revenueToday) : '—'} />
        <Figure label="Vector records" value={stats ? (stats.vectorCount == null ? 'off' : fmt.num(stats.vectorCount)) : '—'} />
      </div>

      <div className="space-y-2 p-3">
        {!confirming ? (
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-sm text-slate-900">Reset simulation</p>
              <p className="text-xs text-slate-600">Clear live park state; users and history are kept.</p>
            </div>
            <button type="button" onClick={() => setConfirming(true)} disabled={isResetting || !canReset}
              className="inline-flex shrink-0 items-center gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-1.5 text-sm font-medium text-red-700 transition-colors hover:bg-red-500/20 disabled:cursor-not-allowed disabled:opacity-50">
              <RotateCcw className={`h-4 w-4 ${isResetting ? 'animate-spin' : ''}`} aria-hidden="true" />
              {isResetting ? 'Resetting…' : 'Reset'}
            </button>
          </div>
        ) : (
          <div role="alertdialog" aria-labelledby="reset-confirm-title" className="rounded-md border border-red-500/40 bg-red-500/10 p-2.5">
            <p id="reset-confirm-title" className="flex items-center gap-2 text-sm font-medium text-red-800">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" /> Reset the live simulation?
            </p>
            <p className="mt-1 text-xs text-red-800/80">
              This clears active visitors and agent controls for everyone using this deployment. Historical data is kept.
            </p>
            <div className="mt-2 flex justify-end gap-2">
              <button type="button" onClick={() => setConfirming(false)} className="btn-secondary" autoFocus>Cancel</button>
              <button type="button" onClick={handleResetSimulation}
                className="inline-flex items-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-500">
                <RotateCcw className="h-4 w-4" aria-hidden="true" /> Reset simulation
              </button>
            </div>
          </div>
        )}
        <Note>
          Regenerating the historical dataset is the Data Generator&rsquo;s backfill job
          (<Env>npm run generate</Env> in that service), not something this dashboard does.
        </Note>
      </div>
    </Panel>
  )
}

function Figure({ label, value }) {
  return (
    <div className="px-3 py-2">
      <p className="text-[10px] uppercase tracking-wider text-slate-500">{label}</p>
      <p className="font-mono text-lg font-semibold tabular-nums text-slate-950">{value}</p>
    </div>
  )
}

/* ---------- browser preferences ---------- */

function UISettings({ className }) {
  const { settings, updateUISettings, resetSettings } = useSettings()
  const { register, handleSubmit, reset, formState: { isDirty } } = useForm({
    defaultValues: settings.ui
  })

  useEffect(() => {
    reset(settings.ui)
  }, [settings.ui, reset])

  const onSubmit = (data) => {
    updateUISettings(data)
    toast.success('Preferences saved')
  }

  return (
    <Panel title="Display preferences · this browser" className={className}>
      <form onSubmit={handleSubmit(onSubmit)} className="grid grid-cols-1 gap-4 md:grid-cols-2">
        <div>
          <label htmlFor="refreshInterval" className="mb-1 block text-xs font-medium text-slate-700">Polling interval</label>
          <select id="refreshInterval" {...register('refreshInterval', { valueAsNumber: true })} className="input-field py-1.5">
            <option value={10000}>10 seconds</option>
            <option value={30000}>30 seconds</option>
            <option value={60000}>1 minute</option>
            <option value={300000}>5 minutes</option>
          </select>
          <p className="mt-1 text-[11px] text-slate-500">How often the domain pages refetch their analytics.</p>
        </div>

        <div>
          <span className="mb-1 block text-xs font-medium text-slate-700">Live alerts</span>
          <label className="flex items-center gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800">
            <input type="checkbox" {...register('showRealTimeAlerts')}
              className="h-4 w-4 rounded border-slate-400 bg-white text-brand-500 focus:ring-brand-500 focus:ring-offset-0" />
            Show toasts for live-feed alerts
          </label>
          <p className="mt-1 text-[11px] text-slate-500">Pop-up notifications for alerts pushed over the generator&rsquo;s WebSocket.</p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 md:col-span-2">
          <button type="submit" className="btn-primary" disabled={!isDirty}>
            <Save className="h-4 w-4" aria-hidden="true" /> Save preferences
          </button>
          <button
            type="button"
            onClick={() => {
              if (confirm('Clear the display preferences this browser has saved?')) {
                resetSettings()
                toast.success('Browser settings cleared')
              }
            }}
            className="btn-secondary"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" /> Clear saved browser settings
          </button>
        </div>
      </form>
    </Panel>
  )
}

