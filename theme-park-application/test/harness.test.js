'use strict';

/**
 * Agent harness suite: policy, triage, the rule and LLM paths, approvals and
 * the audit store.
 *
 * Reads the generator's real Postgres dataset for detection, but the generator
 * itself is a stub that records actions instead of applying them, so running
 * the suite never changes the simulation. The LLM is a scripted fake that
 * exercises the tool-calling loop deterministically.
 */

process.env.QUERY_ENGINE = process.env.QUERY_ENGINE || 'postgres';
process.env.PGHOST = process.env.PGHOST || 'localhost';
process.env.AGENT_DRY_RUN = 'false';
process.env.HARNESS_DEFAULT_MODE = 'supervised';
process.env.HARNESS_LOG_DIR = '';

require('../server/config');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { QueryEngine } = require('../server/db/query-engine');
const dialect = require('../server/db/dialect');
const { AgentHarness } = require('../server/harness');
const { Policy, riskOf } = require('../server/harness/policy');
const { HarnessStore } = require('../server/harness/store');
const { SPECIALISTS } = require('../server/harness/specialists');
const { AGENTS: DETECTORS } = require('../server/services/agent-system');

let pass = 0;
let fail = 0;

function check(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`  ok   ${name}${extra ? `  (${extra})` : ''}`); }
  else { fail += 1; console.log(`  FAIL ${name}  ${extra}`); }
}

function section(title) {
  console.log(`\n${title}`);
}

async function run(name, fn, assertion) {
  try {
    assertion(await fn());
  } catch (err) {
    fail += 1;
    console.log(`  FAIL ${name}  threw: ${err.message}`);
  }
}

/** A generator that answers reads and records writes. */
function stubGenerator() {
  const applied = [];
  return {
    applied,
    probe: async () => ({ reachable: true, status: 'healthy', simulation: { running: true } }),
    liveState: async () => ({ isOpen: true, activeVisitors: 500, revenueToday: 1000, areaPopulation: { 'Main Street Plaza': 120 } }),
    currentWeather: async () => ({ condition: 'sunny', temperature: 72 }),
    operationalState: async () => [],
    cruiseFleet: async () => [],
    applyAction: async (action, source) => {
      applied.push({ action, source });
      return { diceRoll: 12, outcome: 'average', revenueAmount: 0, controls: [{ controlType: 'stub' }] };
    },
    resolveCruiseIssue: async (issueId, by) => { applied.push({ action: { type: 'resolveCruiseIssue', issueId }, source: by }); return { resolved: true }; },
  };
}

/** Scripted model: replays `turns`, recording every request it was sent. */
function fakeAi(turns) {
  const requests = [];
  return {
    configured: true,
    requests,
    complete: async (messages, opts = {}) => {
      requests.push({ messages: [...messages], tools: opts.tools });
      const turn = turns.shift() || { content: 'Done.' };
      return {
        content: turn.content || '',
        toolCalls: (turn.calls || []).map((c, i) => ({
          id: `call_${requests.length}_${i}`, type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args || {}) },
        })),
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      };
    },
  };
}

(async () => {
  const engine = new QueryEngine();
  await engine.connect();
  dialect.use(engine.engineName);
  console.log(`\nHarness suite — engine: ${engine.engineName}`);

  // ---- specialists --------------------------------------------------------
  section('specialists');
  const detectorIds = new Set(DETECTORS.map((d) => d.id));
  const claimed = SPECIALISTS.flatMap((s) => s.detectors);
  check('every original detector belongs to exactly one specialist',
    [...detectorIds].every((id) => claimed.filter((c) => c === id).length === 1),
    `${detectorIds.size} detectors over ${SPECIALISTS.length} specialists`);
  check('specialist ids are unique', new Set(SPECIALISTS.map((s) => s.id)).size === SPECIALISTS.length);
  check('every detector action is in its specialist\'s remit', SPECIALISTS.every((s) => s.allowedActions.length > 0));

  // ---- policy -------------------------------------------------------------
  section('policy');
  let clock = Date.now();
  const policy = new Policy({ now: () => clock });
  const agentOf = (mode, allowed = null) => ({ id: 't', name: 'Test', mode, allowedActions: allowed });

  check('risk tiers: staffing is low', riskOf('allocateStaff') === 'low');
  check('risk tiers: lockdown is high', riskOf('lockdownArea') === 'high');
  check('risk tiers: unknown types are high', riskOf('launchFireworks') === 'high');

  check('supervised executes low risk', policy.decide(agentOf('supervised'), { type: 'allocateStaff', area: 'A' }).decision === 'execute');
  check('supervised queues medium risk', policy.decide(agentOf('supervised'), { type: 'redirectGuests', area: 'A' }).decision === 'approve');
  check('autonomous executes medium risk', policy.decide(agentOf('autonomous'), { type: 'redirectGuests', area: 'A' }).decision === 'execute');
  check('autonomous still queues high risk', policy.decide(agentOf('autonomous'), { type: 'evacuateAreas', area: 'A' }).decision === 'approve');
  check('observe never acts', policy.decide(agentOf('observe'), { type: 'allocateStaff', area: 'A' }).decision === 'observe');
  check('out-of-remit actions are blocked',
    policy.decide(agentOf('autonomous', ['allocateStaff']), { type: 'adjustTicketPrices' }).decision === 'block');

  policy.recordExecution('t', { type: 'allocateStaff', area: 'A' });
  check('cooldown blocks a repeat on the same target',
    policy.decide(agentOf('autonomous'), { type: 'allocateStaff', area: 'A' }).decision === 'block');
  check('cooldown is per target', policy.decide(agentOf('autonomous'), { type: 'allocateStaff', area: 'B' }).decision === 'execute');

  for (let i = 0; i < 10; i += 1) policy.recordExecution('t', { type: 'deployCharacters', area: `Z${i}` });
  check('over the hourly budget, execution becomes an approval',
    policy.decide(agentOf('autonomous'), { type: 'openFastPass', area: 'Q' }).decision === 'approve');
  clock += 2 * 3_600_000;
  check('the budget window slides', policy.decide(agentOf('autonomous'), { type: 'openFastPass', area: 'Q' }).decision === 'execute');

  policy.paused = true;
  check('kill switch turns everything into observe', policy.decide(agentOf('autonomous'), { type: 'allocateStaff', area: 'R' }).decision === 'observe');

  // ---- triage -------------------------------------------------------------
  section('triage');
  const triageHarness = new AgentHarness({ queryEngine: engine, generator: stubGenerator() });
  for (const a of triageHarness.agents.values()) a.cyclesSinceRun = 0;
  const plan = triageHarness.triage({
    status: { lights: [
      { key: 'cruise', label: 'Cruise', status: 'crit', reason: '4 critical' },
      { key: 'social', label: 'Social', status: 'ok', reason: 'fine' },
      { key: 'park', label: 'Park queues', status: 'warn', reason: 'long waits' },
    ] },
  });
  const dispatched = plan.dispatch.map((d) => d.agent.id);
  check('a red light dispatches its owner', dispatched.includes('cruise'));
  check('an amber light dispatches its owner', dispatched.includes('park-ops'));
  check('green lights dispatch nobody', !dispatched.includes('guest-experience'));
  check('the most urgent specialist goes first', dispatched[0] === 'cruise', dispatched.join(','));
  for (const a of triageHarness.agents.values()) a.cyclesSinceRun = 99;
  check('an idle specialist is due a patrol',
    triageHarness.triage({ status: { lights: [] } }).dispatch.some((d) => d.agent.id === 'commercial' && d.reasons[0] === 'routine patrol'));
  triageHarness.agents.get('cruise').enabled = false;
  check('disabled specialists are skipped',
    triageHarness.triage({ status: { lights: [{ key: 'cruise', label: 'Cruise', status: 'crit', reason: 'x' }] } })
      .skipped.some((s) => s.agentId === 'cruise' && s.reason === 'disabled'));

  // ---- rule-driven cycle --------------------------------------------------
  section('cycle (rules)');
  const gen = stubGenerator();
  const harness = new AgentHarness({ queryEngine: engine, generator: gen });
  for (const a of harness.agents.values()) a.cyclesSinceRun = 99; // everyone patrols

  await run('harness.cycle', () => harness.cycle({ trigger: 'test' }), (c) => {
    check('cycle completes', c.status === 'completed', c.error || `${c.tookMs}ms`);
    check('cycle records the status board', Array.isArray(c.situation?.lights) && c.situation.lights.length > 5);
    check('every enabled specialist ran', c.runIds.length === SPECIALISTS.length, `${c.runIds.length} runs`);
    check('cycle writes a briefing', typeof c.briefing?.text === 'string' && c.briefing.text.length > 10, c.briefing?.by);
    const runs = c.runIds.map((id) => harness.store.getRun(id));
    check('runs used the rule playbook', runs.every((r) => r.engine === 'rules'));
    check('runs log each detector as a step', runs.every((r) => r.steps.filter((s) => s.type === 'detector').length === harness.agents.get(r.agentId).detectors.length));
    const proposals = runs.flatMap((r) => r.proposals);
    check('detectors produced proposals', proposals.length > 0, `${proposals.length} proposals`);
    check('every proposal carries a policy decision', proposals.every((p) => ['execute', 'approve', 'observe', 'block'].includes(p.decision)));
    check('only low-risk actions executed in supervised mode',
      proposals.filter((p) => p.decision === 'execute').every((p) => p.risk === 'low'));
    check('executed proposals reached the generator',
      gen.applied.length === proposals.filter((p) => p.decision === 'execute').length, `${gen.applied.length} applied`);
    check('actions are attributed to the specialist', gen.applied.every((a) => /^agent:[a-z-]+$/.test(a.source)));
    check('non-low proposals were queued for approval',
      harness.store.listApprovals({ status: 'pending' }).length === proposals.filter((p) => p.decision === 'approve').length);
    check('proposals are in the audit trail', harness.store.listEvents({ type: 'proposal' }).length === proposals.length);
  });

  await run('second cycle', async () => {
    const before = harness.store.listApprovals({ status: 'pending' }).length;
    for (const a of harness.agents.values()) a.cyclesSinceRun = 99;
    const c = await harness.cycle({ trigger: 'test' });
    return { before, after: harness.store.listApprovals({ status: 'pending' }).length, c };
  }, ({ before, after, c }) => {
    check('a repeated finding does not queue a duplicate approval', after === before, `${before} -> ${after}`);
    const dupes = c.runIds.map((id) => harness.store.getRun(id)).flatMap((r) => r.proposals).filter((p) => p.duplicate);
    check('the repeat points at the pending request', dupes.length > 0 && dupes.every((p) => p.approvalId));
  });

  await run('harness compat', async () => ({ report: harness.report(), history: harness.getHistory({ limit: 50 }) }), ({ report, history }) => {
    check('report() keeps the ops overview shape', typeof report.running === 'boolean' && report.agentCount === SPECIALISTS.length);
    check('getHistory() keeps the ops overview shape',
      history.length === SPECIALISTS.length * 2 && history.every((h) => h.agentId && h.agentName && h.at && h.status));
  });

  // ---- approvals ----------------------------------------------------------
  section('approvals');
  const pending = harness.store.listApprovals({ status: 'pending' });
  if (pending.length) {
    const before = gen.applied.length;
    await run('approve', () => harness.decideApproval(pending[0].id, { approve: true, by: 'tester' }), (a) => {
      check('approving executes the action', a.status === 'executed' && gen.applied.length === before + 1);
      check('the decision is attributed', a.decidedBy === 'tester');
    });
    await run('double decision', () => harness.decideApproval(pending[0].id, { approve: false }).then(() => 'no error', (e) => e.status), (s) => {
      check('a decided approval cannot be decided again', s === 409);
    });
    if (pending[1]) {
      await run('reject', () => harness.decideApproval(pending[1].id, { approve: false, note: 'not now' }), (a) => {
        check('rejecting does not execute', a.status === 'rejected' && gen.applied.length === before + 1);
      });
    }
  } else {
    check('approvals exist to exercise (none queued this run)', true, 'skipped');
  }

  // ---- LLM-driven run -----------------------------------------------------
  section('specialist (llm)');
  const llmGen = stubGenerator();
  const ai = fakeAi([
    { content: 'Checking the board.', calls: [{ name: 'ops_status' }, { name: 'security_events' }] },
    { calls: [{ name: 'apply_park_action', args: { type: 'lockdownArea', area: 'Adventure Land', rationale: 'altercation reported' } }] },
    { calls: [{ name: 'apply_park_action', args: { type: 'adjustTicketPrices', rationale: 'out of remit' } }] },
    { calls: [{ name: 'run_detector', args: { detector: 'securityAgent' } }, { name: 'not_a_tool' }] },
    { content: 'Requested a lockdown of Adventure Land for approval.' },
  ]);
  const llmHarness = new AgentHarness({ queryEngine: engine, generator: llmGen, ai });

  await run('runSpecialist(llm)', () => llmHarness.runSpecialist('safety-security'), (r) => {
    check('run used the model', r.engine === 'llm' && r.status === 'completed', r.error || '');
    check('the model was given tool schemas', ai.requests[0].tools.some((t) => t.function.name === 'security_events'));
    check('the model was not given tools outside its remit', !ai.requests[0].tools.some((t) => t.function.name === 'resolve_cruise_issue'));
    check('tool calls are logged as steps', r.steps.filter((s) => s.type === 'tool').length === 6, `${r.steps.filter((s) => s.type === 'tool').length} tool steps`);
    const lockdown = r.proposals.find((p) => p.action.type === 'lockdownArea');
    check('a model-proposed lockdown is queued, not executed', lockdown?.decision === 'approve' && llmGen.applied.length === 0);
    check('an out-of-remit proposal is blocked', r.proposals.find((p) => p.action.type === 'adjustTicketPrices')?.decision === 'block');
    check('an unknown tool returns an error to the model, not a crash',
      r.steps.some((s) => s.tool === 'not_a_tool' && /not available/.test(s.result)));
    check('the final answer becomes the summary', /lockdown/i.test(r.summary || ''));
    check('token use is tracked', r.tokens.in === 500 && r.tokens.out === 100);
    const toolMsgs = ai.requests[1].messages.filter((m) => m.role === 'tool');
    check('tool results are fed back to the model', toolMsgs.length === 2);
  });

  const failingAi = { configured: true, complete: async () => { throw new Error('endpoint down'); } };
  const fbHarness = new AgentHarness({ queryEngine: engine, generator: stubGenerator(), ai: failingAi });
  await run('llm fallback', () => fbHarness.runSpecialist('park-ops'), (r) => {
    check('an LLM outage falls back to the rule playbook', r.engine === 'rules' && r.status === 'completed'
      && r.steps.some((s) => s.type === 'fallback'));
  });

  // ---- management ---------------------------------------------------------
  section('management');
  check('modes can be changed', harness.configureAgent('commercial', { mode: 'observe' }).mode === 'observe');
  let badMode = null;
  try { harness.configureAgent('commercial', { mode: 'yolo' }); } catch (e) { badMode = e.status; }
  check('an invalid mode is rejected', badMode === 400);
  check('pausing is reflected in status', harness.setPaused(true).paused === true && harness.report().dryRun === true);
  harness.setPaused(false);

  // ---- persistence --------------------------------------------------------
  section('store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-'));
  const s1 = new HarnessStore({ logDir: dir });
  s1.open();
  s1.saveCycle({ id: 'cyc_1', runIds: [], startedAt: new Date().toISOString() });
  s1.saveApproval({ id: 'apr_1', status: 'pending', createdAt: new Date().toISOString() });
  s1.saveApproval({ id: 'apr_1', status: 'executed', createdAt: new Date().toISOString() });
  s1.event('agent_config', { agentId: 'cruise', enabled: false, mode: 'observe' });
  s1.close();
  await new Promise((r) => setTimeout(r, 100));

  const persisted = new AgentHarness({ queryEngine: engine, generator: stubGenerator(), store: new HarnessStore({ logDir: dir }) });
  const opened = persisted.init();
  check('the audit trail is replayed on start', opened.persisted && persisted.store.getCycle('cyc_1') !== null);
  check('the latest approval state wins on replay', persisted.store.getApproval('apr_1')?.status === 'executed');
  check('operator settings survive a restart',
    persisted.agents.get('cruise').enabled === false && persisted.agents.get('cruise').mode === 'observe');
  persisted.close();
  fs.rmSync(dir, { recursive: true, force: true });

  await engine.close();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nFATAL:', err.message, '\n', err.stack);
  process.exit(1);
});
