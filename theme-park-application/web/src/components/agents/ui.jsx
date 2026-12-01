import { useEffect, useRef, useState } from 'react'
import {
  Gauge, Heart, Shield, Wrench, DollarSign, Ship, Bot, X,
} from 'lucide-react'
import { fmt } from '../ops/ui'

/** Small building blocks shared by the agent console panels. */

const AGENT_ICONS = { gauge: Gauge, heart: Heart, shield: Shield, wrench: Wrench, dollar: DollarSign, ship: Ship }

export function AgentIcon({ icon, className = 'h-4 w-4' }) {
  const Icon = AGENT_ICONS[icon] || Bot
  return <Icon className={className} aria-hidden="true" />
}

const BADGE = 'inline-flex items-center gap-1 whitespace-nowrap rounded border px-1.5 py-px font-mono text-[10px] font-semibold uppercase tracking-wide'

const RISK = {
  low: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
  medium: 'border-amber-400/40 bg-amber-400/10 text-amber-800',
  high: 'border-red-500/50 bg-red-500/15 text-red-700',
}

export function RiskBadge({ risk }) {
  return <span className={`${BADGE} ${RISK[risk] || RISK.high}`}>{risk || 'high'} risk</span>
}

const DECISION = {
  execute: { cls: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700', label: 'executed' },
  approve: { cls: 'border-amber-400/40 bg-amber-400/10 text-amber-800', label: 'needs approval' },
  observe: { cls: 'border-slate-400 bg-slate-300/30 text-slate-700', label: 'observed' },
  block: { cls: 'border-red-500/50 bg-red-500/15 text-red-700', label: 'blocked' },
}

export function DecisionBadge({ decision }) {
  const d = DECISION[decision] || DECISION.block
  return <span className={`${BADGE} ${d.cls}`}>{d.label}</span>
}

const APPROVAL = {
  pending: 'border-amber-400/40 bg-amber-400/10 text-amber-800',
  executed: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700',
  rejected: 'border-slate-400 bg-slate-300/30 text-slate-700',
  expired: 'border-slate-300 bg-slate-200/50 text-slate-600',
  failed: 'border-red-500/50 bg-red-500/15 text-red-700',
}

export function ApprovalStatusBadge({ status }) {
  return <span className={`${BADGE} ${APPROVAL[status] || APPROVAL.expired}`}>{status}</span>
}

const MODE = {
  autonomous: 'border-brand-500/40 bg-brand-500/10 text-brand-700',
  supervised: 'border-sky-500/30 bg-sky-500/10 text-sky-700',
  observe: 'border-slate-400 bg-slate-300/30 text-slate-700',
}

export function ModeBadge({ mode, prefix = '' }) {
  return <span className={`${BADGE} ${MODE[mode] || MODE.observe}`}>{prefix}{mode}</span>
}

export function Tag({ children, className = '', title }) {
  return <span title={title} className={`${BADGE} border-slate-300 bg-slate-200/60 text-slate-700 ${className}`}>{children}</span>
}

/** The scope an action touches; mirrors targetOf() in server/harness/policy.js. */
export function targetOf(action = {}) {
  return String(action.issueId || action.attraction || action.area || action.targetArea || action.location || '*')
}

/** '*' is the policy's "no specific target"; say so in words. */
export const targetLabel = (t) => (t === '*' || !t ? 'park-wide' : t)

function paramText(v) {
  if (Array.isArray(v)) return v.length > 3 ? `${v.slice(0, 3).join(', ')} +${v.length - 3} more` : v.join(', ')
  return typeof v === 'object' ? JSON.stringify(v) : String(v)
}

/** Action parameters other than type, as compact key: value chips. */
export function ActionParams({ action = {} }) {
  const entries = Object.entries(action).filter(([k, v]) => k !== 'type' && v != null && v !== '')
  if (!entries.length) return null
  return (
    <div className="flex flex-wrap gap-1">
      {entries.map(([k, v]) => (
        <span key={k} title={typeof v === 'object' ? JSON.stringify(v) : String(v)}
          className="max-w-full truncate rounded bg-slate-200/80 px-1.5 py-px font-mono text-[10px] text-slate-700">
          <span className="text-slate-500">{k}</span> {paramText(v)}
        </span>
      ))}
    </div>
  )
}

/** Time remaining until `to`; amber under 10 minutes, red under 2. */
export function Countdown({ to }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const left = (new Date(to).getTime() - now) / 1000
  if (!(left > 0)) return <span className="font-mono text-red-600">expired</span>
  const cls = left < 120 ? 'text-red-600' : left < 600 ? 'text-amber-700' : 'text-slate-700'
  const mm = Math.floor(left / 60)
  const ss = String(Math.floor(left % 60)).padStart(2, '0')
  return <span className={`font-mono tabular-nums ${cls}`}>{mm}:{ss} left</span>
}

export function Toggle({ checked, onChange, disabled = false, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 ${checked ? 'border-brand-500 bg-brand-500' : 'border-slate-400 bg-slate-200'}`}
    >
      <span className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-[18px]' : 'translate-x-[2px]'}`} />
    </button>
  )
}

/** Segmented control: one of `options` ({ value, label, title }). */
export function Segmented({ value, options, onChange, disabled = false, label }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-slate-300 bg-slate-50/60 p-0.5">
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={o.title}
            disabled={disabled}
            onClick={() => !active && onChange(o.value)}
            className={`rounded px-2 py-0.5 text-[11px] font-semibold transition-colors disabled:opacity-50 ${active ? 'bg-brand-500 text-white' : 'text-slate-600 hover:text-slate-900'}`}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/** Modal confirmation. Escape and the backdrop cancel. */
export function ConfirmDialog({ open, title, children, confirmLabel = 'Confirm', tone = 'danger', busy = false, onConfirm, onCancel }) {
  const confirmRef = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    confirmRef.current?.focus()
    const onKey = (e) => { if (e.key === 'Escape') onCancel() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onCancel])
  if (!open) return null
  const btn = tone === 'danger'
    ? 'inline-flex items-center justify-center gap-2 rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-50'
    : 'btn-primary'
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" onClick={onCancel} />
      <div className="relative w-full max-w-md rounded-lg border border-slate-300 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
          <button type="button" onClick={onCancel} className="rounded p-1 text-slate-600 hover:bg-slate-200 hover:text-slate-900" aria-label="Cancel">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="space-y-2 px-4 py-3 text-sm text-slate-700">{children}</div>
        <div className="flex justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="button" ref={confirmRef} className={btn} disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>
  )
}

export function Empty({ children }) {
  return <p className="px-3 py-6 text-center text-xs text-slate-500">{children}</p>
}

export function ErrorLine({ error }) {
  return (
    <p className="m-3 rounded border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-700">
      Unavailable: {error?.message || 'no data'}
    </p>
  )
}

export const ms = (v) => (v == null ? '—' : v < 1000 ? `${v} ms` : `${fmt.dec(v / 1000)} s`)
export const dateTime = (v) => (v ? new Date(v).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—')
