# web/

React 18 + Vite + Tailwind 3 + react-query v5. One Vite config
(`vite.config.mjs`); config files are `.mjs` because the server is CommonJS.

## Theme

The Cloudera look, light, defined once in `tailwind.config.mjs`: a light grey
page (`bg-slate-50`), white cards (`bg-white shadow-sm` + `border-slate-200`),
near-black text (`text-slate-900`, muted `text-slate-600`), and Cloudera Orange
(`brand-*`, #FF540C) for accents, primary buttons, active states and the first
chart series. `slate-*` is a neutral grey with no tint and `secondary-*` a blue:
nothing in the console is purple, so do not reintroduce indigo, violet or
fuchsia, or the old navy. Accent text uses the 600-700 shades so it reads on
white; tints are `bg-<colour>-500/10` with `border-<colour>-500/30`. Status
colours are emerald/amber/red for ok/warn/crit and are not used for
decoration. Chart chrome (grid, axes, tooltips) is in `components/park360/ui.jsx`.
The font is Plus Jakarta Sans,
bundled from `@fontsource-variable` in `main.jsx` — never load it from Google
Fonts (Cloudera AI workspaces may have no internet; the CSP allows `'self'` and
`data:` fonts only). Shared classes (`.glass-card`, `.btn-primary`,
`.btn-secondary`, `.input-field`, `.status-*`) live in `index.css`.

Build pages from `components/ops/ui.jsx` (Panel, KpiTile, StatusPill, StatusDot,
Sparkline, Ago, fmt) and, for Park 360, `components/park360/ui.jsx`, which also
holds the shared recharts styling. No emojis anywhere: use lucide-react icons.

## Pages

Navigation is by operating domain (`components/Layout.jsx`): Command Center
(`/`) and Incidents; Safety, Security, Maintenance and Guest Flow, each a
`components/domain/DomainShell` with its `/api/ops/*` payload, the domain's
light from the Command Center query and its slice of the incident queue;
Playbooks and Agents; then the Business group (Commercial, Guests, Sourcing,
Port Operations). Old addresses (`/park`, `/iot`, `/park-360`, `/cruise`,
`/customers`) redirect in `App.jsx`. The incident queue and drawer live in
`components/incidents/`; every change sends the operator's name (the top bar
field, `useOperator`). The zone map (`components/command/ZoneMap.jsx`) owns the
park layout; the server only says what is happening in each zone. The Cloudera
connectors (`components/platform/ClouderaConnectors.jsx`) are mocks reported by
the server, shown on Settings and as a card on the Command Center.

## Data

`services/api.js` routes by path: `/api/live/*`, `/api/control/*` and `/ws` go to
the generator, everything else to the application. Both are the page's origin:
the application server proxies the generator's paths and adds its token
(`server/lib/generator-proxy.js`), so the browser never holds a generator
credential. Service endpoints come from the deployment, not
from saved browser settings — `SettingsContext` deliberately ignores stored
endpoints, and stores no API keys.

`WebSocketContext` folds generator messages into state with functional updates;
the handler is created once per connection, so never read state from its
closure.

## Worth not reintroducing

`cacheTime` (react-query v5 silently ignores it; use `gcTime`), `process.env`
in the browser (use `import.meta.env`), hardcoded Cloudera workspace URLs, a
Tailwind v4 `@theme` block (inert under v3), relative Tailwind `content` globs
(they resolve against the CWD and emit a stylesheet with no utilities), and
calling an LLM provider from the browser with a browser-held key.
