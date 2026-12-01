'use strict';

/**
 * Operations 360 suite: the Command Center and domain payloads against the
 * generator's real dataset, and incidents (sync, lifecycle, field teams,
 * persistence), playbooks and the handover. Needs Postgres up and backfilled,
 * like analytics.test.js.
 */

process.env.QUERY_ENGINE = process.env.QUERY_ENGINE || 'postgres';
process.env.PGHOST = process.env.PGHOST || 'localhost';

require('../server/config');

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { QueryEngine } = require('../server/db/query-engine');
const dialect = require('../server/db/dialect');
const operations = require('../server/analytics/operations');
const { IncidentService } = require('../server/services/incidents');
const playbooks = require('../server/services/playbooks');
const { handover } = require('../server/services/handover');
const { buildRouter } = require('../server/routes');

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}${extra ? `  (${extra})` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${name}  ${extra}`); }
}

function section(title) {
  console.log(`\n${title}`);
}

const STATUSES = ['ok', 'warn', 'crit'];

(async () => {
  const engine = new QueryEngine();
  await engine.connect();
  dialect.use(engine.engineName);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ops-test-'));

  section('Command Center');
  const cc = await operations.commandCenter(engine);
  const domains = ['safety', 'security', 'maintenance', 'guestFlow'];
  check('a light for every domain', domains.every((k) => STATUSES.includes(cc.domains[k]?.status)),
    domains.map((k) => `${k}:${cc.domains[k]?.status}`).join(' '));
  check('overall is the worst domain', cc.overall === ['crit', 'warn', 'ok'].find((s) => domains.some((k) => cc.domains[k].status === s)));
  check('every domain has a reason and three metrics', domains.every((k) => cc.domains[k].reason && cc.domains[k].metrics.length === 3));
  check('sparklines span 24 hours', cc.domains.safety.spark.length === 24 && cc.domains.security.spark.length === 24);
  check('every guest area and support zone is on the map', operations.GUEST_AREAS.every((a) => cc.zones.some((z) => z.key === a))
    && operations.SUPPORT_ZONES.every((a) => cc.zones.some((z) => z.key === a)));
  check('zone tallies are counts', cc.zones.every((z) => [z.safety, z.security, z.anomalies, z.maintenance].every(Number.isInteger)));
  check('the attraction board comes from the generator', cc.ridesSource === 'generator' && cc.attractions.length === 19, `${cc.ridesSource}, ${cc.attractions.length}`);
  check('the feed is worst first', cc.feed.every((f, i) => i === 0 || ({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 })[cc.feed[i - 1].severity] <= ({ CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 })[f.severity]));
  check('safety and security events are split by type', cc.feed.filter((f) => f.source === 'event').every((f) =>
    (f.domain === 'safety') === operations.DOMAINS.safety.eventTypes.includes(f.type)));
  check('a camera seeing fewer people than normal is not a crowd', operations.domainOfDevice('camera', 'people_count', 0, 150) === 'security'
    && operations.domainOfDevice('camera', 'people_count', 300, 150) === 'guestFlow');

  section('Domain pages');
  const safety = await operations.safety(engine, { period: 'month' });
  check('safety counts only safety events', safety.incidentsByType.every((t) => operations.DOMAINS.safety.eventTypes.includes(t.eventType)),
    safety.incidentsByType.map((t) => t.eventType).join(','));
  const security = await operations.security(engine, { period: 'month' });
  check('security counts only security events', security.byType.every((t) => operations.DOMAINS.security.eventTypes.includes(t.eventType)));
  check('security events add up', security.kpis.events.current === security.byType.reduce((s, t) => s + t.total, 0));
  check('camera coverage is a percentage', security.kpis.cameraCoveragePercent >= 0 && security.kpis.cameraCoveragePercent <= 100);
  check('24 hourly buckets for security', security.byHour.length === 24);
  const maintenance = await operations.maintenance(engine, { period: 'month' });
  check('maintenance carries ride availability', Array.isArray(maintenance.rides) && maintenance.rides.length === 19
    && maintenance.rides.every((r) => r.availabilityPercent == null || (r.availabilityPercent >= 0 && r.availabilityPercent <= 100)));
  check('ride minutes are never negative', maintenance.rides.every((r) => Object.values(r.minutes).every((m) => m >= 0)));
  check('rides break down in a month', maintenance.rides.reduce((s, r) => s + r.breakdowns, 0) > 0);
  const flow = await operations.guestFlow(engine, { period: 'week' });
  check('crowd alarms are crowds, not blind cameras', flow.crowdAlarms.every((a) => a.people > a.expected));
  check('guest flow has 24 hourly points', flow.hourly.guests.length === 24 && flow.hourly.avgWait.length === 24);

  section('Incidents');
  const incidents = new IncidentService({ engine, logDir: dir });
  incidents.open();
  const first = await incidents.sync();
  check('the first sync opens incidents from the last 2 hours', first.opened >= 0 && first.candidates >= first.opened, JSON.stringify(first));
  const again = await incidents.sync();
  check('a source opens one incident only', again.opened === 0 && again.merged === 0, JSON.stringify(again));
  const all = incidents.list({ limit: 1000 });
  check('every incident has a playbook with steps', all.every((i) => i.playbook.steps.length > 0));
  check('every incident has SLA deadlines', all.every((i) => i.sla.ackBy && i.sla.resolveBy && i.sla.ackBy <= i.sla.resolveBy));
  check('ids are unique', new Set(all.map((i) => i.id)).size === all.length);
  // The field teams answer every security event; any event incident whose team
  // has been dispatched must show it.
  const answered = await engine.query("SELECT source_id FROM field_responses WHERE source_type = 'security_event' AND dispatched_at IS NOT NULL", { cache: false });
  const answeredIds = new Set(answered.map((x) => `evt:${x.source_id}`));
  const withTeam = all.filter((i) => i.sources.some((src) => answeredIds.has(src)));
  check('field-team progress reaches the timeline', withTeam.every((i) => i.timeline.some((t) => t.type.startsWith('field'))),
    `${withTeam.length} incidents with a field team`);
  const fake = {
    query: async (text) => (/FROM field_responses/.test(text)
      ? [{ id: 'FR1', source_type: 'incident', source_id: 'INC-X', team: 'First Aid', staff_name: 'Maya Okafor', status: 'resolved',
        requested_by: 'operator:Sam', dispatched_at: new Date(Date.now() - 20 * 60_000), on_scene_at: new Date(Date.now() - 15 * 60_000),
        resolved_at: new Date(Date.now() - 60_000), outcome: 'Treated on site' }]
      : []),
  };
  const fieldSvc = new IncidentService({ engine: fake, logDir: '' });
  fieldSvc.ingest({ sourceId: 'evt:F1', source: 'event', domain: 'safety', type: 'medical_assist', severity: 'HIGH',
    title: 'Medical assist', zone: 'Kids Zone', area: 'Princess Gardens', at: new Date(Date.now() - 25 * 60_000).toISOString() });
  const fInc = [...fieldSvc.incidents.values()][0];
  fieldSvc.incidents.delete(fInc.id);
  fInc.id = 'INC-X';
  fieldSvc.incidents.set('INC-X', fInc);
  await fieldSvc.syncField(new Date());
  const fDone = fieldSvc.view(fieldSvc.get('INC-X'));
  check('a field team dispatched to an incident is on its timeline', ['field dispatched', 'field on scene', 'field resolved'].every((t) => fDone.timeline.some((x) => x.type === t)));
  check('the field team resolving it closes the incident', fDone.status === 'resolved' && fDone.resolution === 'Treated on site' && fDone.team === 'First Aid');
  check('its response times come from the field', fDone.acknowledgedAt < fDone.resolvedAt && fDone.resolvedAt >= fDone.openedAt);

  // A synthetic incident, to walk the lifecycle without depending on the data.
  const at = new Date().toISOString();
  incidents.ingest({ sourceId: 'evt:TEST-1', source: 'event', domain: 'security', type: 'unattended_bag', severity: 'HIGH',
    title: 'Unattended bag', detail: 'test', zone: 'Gift Shop Plaza', area: 'Main Street Plaza', at });
  const merged = incidents.ingest({ sourceId: 'evt:TEST-2', source: 'event', domain: 'security', type: 'unattended_bag', severity: 'CRITICAL',
    title: 'Unattended bag', detail: 'second report', zone: 'Gift Shop Plaza', area: 'Main Street Plaza', at });
  const test = incidents.list({ limit: 2000 }).find((i) => i.sources.includes('evt:TEST-1'));
  check('a second report in the same place folds in and escalates', merged === 'merged' && test.count === 2 && test.severity === 'CRITICAL');
  check('a critical unattended bag offers evacuation', test.playbook.steps.some((s) => s.action === 'evacuateSection'));
  const low = playbooks.playbookFor({ type: 'unattended_bag', severity: 'LOW' });
  check('a low one does not', !low.steps.some((s) => s.action === 'evacuateSection'));
  incidents.acknowledge(test.id, { by: 'Sam' });
  let threw = (() => { try { incidents.acknowledge(test.id, {}); return null; } catch (e) { return e; } })();
  check('acknowledging twice is refused', threw?.status === 409);
  threw = (() => { try { incidents.dispatch(test.id, { team: 'Clowns' }); return null; } catch (e) { return e; } })();
  check('an unknown team is refused', threw?.status === 400);
  incidents.dispatch(test.id, { by: 'Sam', team: 'K9 Unit' });
  incidents.step(test.id, { stepId: test.playbook.steps[0].id, by: 'Sam', outcome: 'cordoned' });
  incidents.resolve(test.id, { by: 'Sam', note: 'owner found' });
  const done = incidents.view(incidents.get(test.id));
  check('the lifecycle is on the timeline', ['opened', 'acknowledged', 'dispatched', 'step', 'resolved'].every((t) => done.timeline.some((x) => x.type === t)));
  check('owner and team are recorded', done.owner === 'Sam' && done.team === 'K9 Unit' && done.status === 'resolved');
  const m = incidents.metrics({ hours: 24 });
  check('metrics count by domain', m.domains.security && m.total.opened >= m.domains.security.opened);
  incidents.close();
  const reopened = new IncidentService({ engine, logDir: dir });
  const restored = reopened.open();
  check('incidents survive a restart', restored.restored === incidents.incidents.size && reopened.get(test.id).status === 'resolved');
  check('numbering continues after a restart', reopened.seq === incidents.seq);
  reopened.close();

  section('Playbooks and handover');
  const known = new Set(Object.values(require('../server/harness/policy').RISK).flat());
  check('every playbook action is a known park action', playbooks.list().every((p) => p.steps.every((s) => s.kind !== 'action' || known.has(s.action))));
  check('every dispatch step names a team', playbooks.list().every((p) => p.steps.every((s) => s.kind !== 'dispatch' || Object.values(playbooks.TEAMS).flat().includes(s.team))));
  const h = await handover({ engine, generator: null, incidents: reopened, ai: { isConfigured: () => false }, hours: 8 });
  check('without an LLM the handover is laid out from the facts', h.source === 'template' && /Shift handover/.test(h.note) && /Status/.test(h.note));
  const failing = { isConfigured: () => true, complete: async () => { throw new Error('model down'); } };
  const h2 = await handover({ engine, generator: null, incidents: reopened, ai: failing, hours: 8 });
  check('a failing LLM falls back to the template', h2.source === 'template' && h2.llmError === 'model down');

  section('HTTP');
  const svc = new IncidentService({ engine, logDir: '' });
  svc.ingest({ sourceId: 'evt:HTTP-1', source: 'event', domain: 'security', type: 'unattended_bag', severity: 'CRITICAL',
    title: 'Unattended bag', zone: 'Gift Shop Plaza', area: 'Main Street Plaza', at: new Date().toISOString() });
  const inc = svc.list({ status: 'active' })[0];
  const executed = [];
  const agents = { operatorAction: async (action, opts) => { executed.push({ action, opts }); return { executed: true, outcome: 'success' }; } };
  const dispatched = [];
  const generator = { dispatchTeam: async (body, by) => { dispatched.push({ body, by }); return { staffName: 'Rita Alvarez', team: body.team }; } };
  const app = express();
  app.use(express.json());
  app.use(buildRouter({ engine, generator, ai: {}, vector: {}, agents, notifier: {}, incidents: svc }));
  // eslint-disable-next-line no-unused-vars
  app.use((e, rq, rs, _next) => rs.status(e.status || 500).json({ error: e.message }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (p, body = {}, headers = {}) => {
    const res = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const evac = inc.playbook.steps.find((s) => s.action === 'evacuateSection');
  let r = await post(`/api/incidents/${inc.id}/steps/${evac.id}`, { by: 'Sam' });
  check('a high-risk step needs confirming', r.status === 409 && r.body.needsConfirm && executed.length === 0);
  r = await post(`/api/incidents/${inc.id}/steps/${evac.id}`, { by: 'Sam', confirm: true });
  check('confirmed, it runs through the harness with the incident area', r.status === 200 && executed[0]?.action.type === 'evacuateSection'
    && executed[0].action.area === 'Main Street Plaza' && executed[0].opts.incidentId === inc.id);
  const k9 = inc.playbook.steps.find((s) => s.kind === 'dispatch' && s.team === 'K9 Unit');
  r = await post(`/api/incidents/${inc.id}/steps/${k9.id}`, { by: 'Sam' });
  check('a dispatch step sends the team to the generator', r.status === 200 && dispatched[0]?.body.team === 'K9 Unit'
    && dispatched[0].body.incidentId === inc.id && /Rita Alvarez/.test(r.body.steps[k9.id].outcome));
  r = await post(`/api/incidents/${inc.id}/resolve`, { note: 'x' }, { 'Sec-Fetch-Site': 'cross-site' });
  check('a cross-site change is refused', r.status === 403);
  r = await post(`/api/incidents/${inc.id}/resolve`, { by: 'Sam<script>', note: 'cleared' });
  check('the operator name is cleaned', r.status === 200 && r.body.timeline.at(-1).by === 'Samscript');
  const list = await (await fetch(`${base}/api/incidents?status=resolved`)).json();
  check('the list filters by status', list.incidents.length >= 1 && list.incidents.every((i) => i.status === 'resolved'));
  server.close();

  await engine.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error('\nFATAL:', e.message, '\n', e.stack);
  process.exit(1);
});
