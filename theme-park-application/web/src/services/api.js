import { combineUrl } from '../utils/urlUtils'

/**
 * API routing.
 *
 * The dashboard now talks to two services, and which one depends on the path:
 *
 *   /api/live/*       the Data Generator — sub-5-second state. Impala cannot
 *   /api/control/*    serve this, because Iceberg commits batch to minutes.
 *
 *   everything else   the Application — analytics over Impala, LLM, vector
 *                     search, agents.
 *
 * Routing by prefix rather than per-call-site means components keep calling one
 * helper and the split stays in one place. Previously every call went to a
 * single `dataGenerator.endpoint`, because the two halves were one process.
 */

const GENERATOR_PREFIXES = ['/api/live/', '/api/control/']

export function isGeneratorPath(path) {
  const p = String(path || '')
  return GENERATOR_PREFIXES.some((prefix) => p.startsWith(prefix))
}

/** Absolute URL for a path, routed to the right service. */
export function apiUrl(settings, path) {
  const base = isGeneratorPath(path)
    ? settings?.dataGenerator?.endpoint
    : settings?.application?.endpoint
  // An unset base is a configuration problem, not something to paper over with
  // a relative URL that would 404 against whichever origin served the bundle.
  if (!base) return ''
  return combineUrl(base, path)
}

/** WebSocket URL. Only the generator has one. */
export function wsUrl(settings) {
  return settings?.dataGenerator?.websocketUrl || ''
}

const DEFAULT_TIMEOUT_MS = 20000

/**
 * fetch with a timeout and a structured result.
 *
 * Returns `{ ok, status, data, error }` rather than throwing on a 4xx, so a
 * component can render a message instead of unmounting into an error boundary.
 */
export async function apiFetch(settings, path, { method = 'GET', body = null, timeoutMs = DEFAULT_TIMEOUT_MS, signal = null } = {}) {
  const url = apiUrl(settings, path)
  if (!url) {
    return { ok: false, status: 0, data: null, error: 'Service endpoint is not configured' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  // Respect an upstream abort (react-query cancellation) as well as our timeout.
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true })

  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })

    const text = await res.text()
    let data = null
    if (text) {
      try { data = JSON.parse(text) } catch { data = { raw: text } }
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data,
        error: data?.error || `${method} ${path} failed with ${res.status}`,
      }
    }
    return { ok: true, status: res.status, data, error: null }
  } catch (err) {
    const aborted = err.name === 'AbortError'
    return {
      ok: false,
      status: 0,
      data: null,
      error: aborted ? `${method} ${path} timed out` : err.message,
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Throwing variants, for use inside react-query where a rejected promise is
 * how a failed query is signalled.
 */
export async function apiGet(settings, path, opts) {
  const res = await apiFetch(settings, path, { ...opts, method: 'GET' })
  if (!res.ok) throw new Error(res.error)
  return res.data
}

export async function apiPost(settings, path, body, opts) {
  const res = await apiFetch(settings, path, { ...opts, method: 'POST', body })
  if (!res.ok) throw new Error(res.error)
  return res.data
}

export default { apiUrl, wsUrl, apiFetch, apiGet, apiPost, isGeneratorPath }
