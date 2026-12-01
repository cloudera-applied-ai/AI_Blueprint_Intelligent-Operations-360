'use strict';

/**
 * The agent harness: an orchestrator that manages a team of specialist agents.
 *
 *   cycle (every AGENT_INTERVAL_MS, or on demand)
 *     1. situation   one ops overview — the same payload the console renders
 *     2. triage      a specialist is dispatched when a status light it owns is
 *                    amber/red, or when it is due a routine patrol
 *     3. dispatch    specialists run in parallel (HARNESS_CONCURRENCY). Each
 *                    reasons with an LLM in a tool-calling loop when one is
 *                    configured, otherwise runs its rule-based detectors
 *     4. govern      every proposed action goes through the policy: execute,
 *                    queue for a person, record only, or refuse
 *     5. brief       a shift briefing summarising what was seen and done
 *
 * Everything — cycles, runs, tool calls, proposals, decisions, approvals — is
 * kept in the store as an audit trail.
 *
 * This replaces services/agent-system.js as the thing that acts. That module
 * remains as the detector library, and the harness keeps its report() and
 * getHistory() shapes so the ops overview reads either.
 */

const config = require('../config');
const ops = require('../analytics/ops');
const { AGENTS: DETECTORS } = require('../services/agent-system');
const { SPECIALISTS, COMMON_TOOLS, EXTRA_DETECTORS } = require('./specialists');
const { Policy, MODES, riskOf, targetOf } = require('./policy');
const { schemaFor, callTool, clip } = require('./tools');
const { HarnessStore, newId } = require('./store');

const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const ALERTING = new Set(['warn', 'crit']);

/** Run fn over items with at most `limit` in flight. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

class AgentHarness {
  constructor({ queryEngine, generator, ai = null, vector = null, notifier = null, store = null, policy = null }) {
    this.engine = queryEngine;
    this.generator = generator;
    this.ai = ai;
    this.vector = vector;
    this.notifier = notifier;
    this.store = store || new HarnessStore({ logDir: config.harness.logDir });
    this.policy = policy || new Policy();

    this.detectors = new Map([...DETECTORS, ...EXTRA_DETECTORS].map((d) => [d.id, d]));
    this.agents = new Map(SPECIALISTS.map((s) => [s.id, {
      ...s,
      enabled: true,
      mode: MODES.includes(config.harness.defaultMode) ? config.harness.defaultMode : 'supervised',
      cyclesSinceRun: Infinity,
      stats: { runs: 0, proposals: 0, executed: 0, approvalsRequested: 0, blocked: 0, errors: 0 },
      lastRunAt: null,
      lastSummary: null,
      lastStatus: null,
    }]));

    this.timer = null;
    this.running = false;
    this.cycleInFlight = null;
  }

  /** Open the store and restore operator settings. Call once at startup. */
  init() {
    const opened = this.store.open();
    // Newest agent_config event per agent wins.
    const seen = new Set();
    for (const ev of this.store.listEvents({ limit: 5000, type: 'agent_config' })) {
      if (seen.has(ev.agentId)) continue;
      seen.add(ev.agentId);
      const agent = this.agents.get(ev.agentId);
      if (!agent) continue;
      if (typeof ev.enabled === 'boolean') agent.enabled = ev.enabled;
      if (MODES.includes(ev.mode)) agent.mode = ev.mode;
    }
    const pause = this.store.listEvents({ limit: 1, type: 'harness_pause' })[0];
    if (pause) this.policy.paused = Boolean(pause.paused);
    return opened;
  }

  get llmActive() {
    return Boolean(this.ai?.configured && config.harness.useLlm);
  }

  // -------------------------------------------------------------------------
  // Orchestration
  // -------------------------------------------------------------------------

  /** One orchestration cycle. Concurrent calls share the cycle in flight. */
  cycle({ trigger = 'schedule', by = 'scheduler', only = null } = {}) {
    if (this.cycleInFlight) return this.cycleInFlight;
    this.cycleInFlight = this.runCycle({ trigger, by, only }).finally(() => { this.cycleInFlight = null; });
    return this.cycleInFlight;
  }

  async runCycle({ trigger, by, only }) {
    const cycle = {
      id: newId('cyc'),
      trigger,
      by,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      engine: this.llmActive ? 'llm' : 'rules',
      paused: this.policy.paused,
      situation: null,
      dispatched: [],
      skipped: [],
      runIds: [],
      totals: { proposals: 0, executed: 0, approvals: 0, observed: 0, blocked: 0, errors: 0 },
      briefing: null,
      status: 'running',
    };
    this.store.saveCycle(cycle);
    this.expireApprovals();

    try {
      const situation = await ops.overview(this.engine, {
        generator: this.generator, agents: this, ai: this.ai, vector: this.vector,
        agentsEnabled: config.agents.enabled,
      });
      cycle.situation = {
        overall: situation.status?.overall,
        lights: (situation.status?.lights || []).map(({ key, label, status, reason }) => ({ key, label, status, reason })),
        alerts: (situation.alerts || []).length,
      };

      const plan = this.triage(situation, { only });
      cycle.dispatched = plan.dispatch.map(({ agent, reasons }) => ({ agentId: agent.id, name: agent.name, reasons }));
      cycle.skipped = plan.skipped;

      for (const agent of this.agents.values()) agent.cyclesSinceRun += 1;

      const runs = await mapLimit(plan.dispatch, config.harness.concurrency, ({ agent, reasons }) =>
        this.runSpecialist(agent.id, { situation, reasons, cycleId: cycle.id, trigger }));

      cycle.runIds = runs.map((r) => r.id);
      for (const r of runs) {
        for (const p of r.proposals) {
          cycle.totals.proposals += 1;
          if (p.decision === 'execute') cycle.totals.executed += 1;
          else if (p.decision === 'approve') cycle.totals.approvals += 1;
          else if (p.decision === 'observe') cycle.totals.observed += 1;
          else cycle.totals.blocked += 1;
        }
        if (r.status === 'error') cycle.totals.errors += 1;
      }

      cycle.briefing = await this.brief(cycle, runs, situation);
      cycle.status = 'completed';
    } catch (err) {
      cycle.status = 'error';
      cycle.error = err.message;
      console.error('Warning: Harness cycle failed:', err.message);
    }

    cycle.finishedAt = new Date().toISOString();
    cycle.tookMs = new Date(cycle.finishedAt) - new Date(cycle.startedAt);
    this.store.saveCycle(cycle);
    if (cycle.totals.proposals) {
      console.log(`Harness cycle ${cycle.id}: ${cycle.dispatched.length} dispatched, `
        + `${cycle.totals.executed} executed, ${cycle.totals.approvals} awaiting approval`);
    }
    return cycle;
  }

  /**
   * Decide who works this cycle. Deterministic on purpose: which specialist
   * looks at what should be explainable from the status board, not a model's
   * whim, and it costs nothing when everything is green.
   */
  triage(situation, { only = null } = {}) {
    const lights = new Map((situation.status?.lights || []).map((l) => [l.key, l]));
    const dispatch = [];
    const skipped = [];

    for (const agent of this.agents.values()) {
      if (only && !only.includes(agent.id)) continue;
      if (!agent.enabled) { skipped.push({ agentId: agent.id, reason: 'disabled' }); continue; }

      const reasons = agent.lights
        .map((k) => lights.get(k))
        .filter((l) => l && ALERTING.has(l.status))
        .map((l) => `${l.label} ${l.status}: ${l.reason}`);

      if (only) reasons.push('requested by operator');
      else if (reasons.length === 0 && agent.cyclesSinceRun >= config.harness.patrolEvery) reasons.push('routine patrol');

      if (reasons.length) dispatch.push({ agent, reasons });
      else skipped.push({ agentId: agent.id, reason: 'nothing in its remit needs attention' });
    }

    // Worst first, so the most urgent specialist gets a concurrency slot first.
    const urgency = (d) => (d.reasons.some((r) => r.includes(' crit:')) ? 0 : d.reasons.some((r) => r.includes(' warn:')) ? 1 : 2);
    dispatch.sort((a, b) => urgency(a) - urgency(b));
    return { dispatch, skipped };
  }

  // -------------------------------------------------------------------------
  // Specialists
  // -------------------------------------------------------------------------

  async runSpecialist(agentId, { situation = null, reasons = ['requested by operator'], cycleId = null, trigger = 'manual' } = {}) {
    const agent = this.agents.get(agentId);
    if (!agent) throw Object.assign(new Error(`Unknown agent "${agentId}"`), { code: 'UNKNOWN_AGENT', status: 404 });

    if (!situation) {
      situation = await ops.overview(this.engine, {
        generator: this.generator, agents: this, ai: this.ai, vector: this.vector, agentsEnabled: config.agents.enabled,
      });
    }

    const run = {
      id: newId('run'),
      cycleId,
      agentId,
      agentName: agent.name,
      trigger,
      reasons,
      mode: this.policy.effectiveMode(agent),
      engine: this.llmActive ? 'llm' : 'rules',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: 'running',
      steps: [],
      findings: [],
      proposals: [],
      notifications: [],
      summary: null,
      severity: null,
      tokens: { in: 0, out: 0 },
    };
    this.store.saveRun(run);
    agent.stats.runs += 1;
    agent.cyclesSinceRun = 0;
    agent.lastRunAt = run.startedAt;

    const ctx = {
      engine: this.engine,
      generator: this.generator,
      situation,
      runDetector: (id) => this.runDetector(agent, run, id),
      act: (proposal) => this.propose(agent, run, proposal),
      notify: (n) => this.notifyOperators(agent, run, n),
    };

    try {
      if (run.engine === 'llm') {
        try {
          await this.reason(agent, run, ctx);
        } catch (err) {
          // A model outage must not leave the park unwatched.
          run.steps.push({ type: 'fallback', at: new Date().toISOString(), detail: `LLM failed (${err.message}); falling back to rules` });
          run.engine = 'rules';
          await this.followRules(agent, run, ctx);
        }
      } else {
        await this.followRules(agent, run, ctx);
      }
      run.status = 'completed';
    } catch (err) {
      run.status = 'error';
      run.error = err.message;
      run.summary = run.summary || `Failed: ${err.message}`;
      agent.stats.errors += 1;
    }

    run.severity = run.findings.map((f) => f.severity).filter(Boolean)
      .sort((a, b) => (SEVERITY_RANK[a] ?? 9) - (SEVERITY_RANK[b] ?? 9))[0] || null;
    run.finishedAt = new Date().toISOString();
    run.tookMs = new Date(run.finishedAt) - new Date(run.startedAt);
    agent.lastSummary = run.summary;
    agent.lastStatus = run.status;
    this.store.saveRun(run);
    return run;
  }

  async runDetector(agent, run, detectorId) {
    if (!agent.detectors.includes(detectorId)) {
      return { error: `Detector "${detectorId}" is not one of ${agent.name}'s: ${agent.detectors.join(', ')}` };
    }
    const finding = await this.detectors.get(detectorId).detect({ engine: this.engine, generator: this.generator });
    if (finding) run.findings.push({ detector: detectorId, ...finding });
    return finding;
  }

  /** Rule mode: run the detector playbook and propose what each rule recommends. */
  async followRules(agent, run, ctx) {
    for (const detectorId of agent.detectors) {
      const at = new Date().toISOString();
      let finding;
      try {
        finding = await ctx.runDetector(detectorId);
      } catch (err) {
        run.steps.push({ type: 'detector', detector: detectorId, at, error: err.message });
        continue;
      }
      run.steps.push({ type: 'detector', detector: detectorId, at, result: finding ? finding.summary : 'nothing to do' });
      if (!finding) continue;

      for (const action of finding.actions || []) {
        await ctx.act({ ...action, kind: action.type === 'resolveCruiseIssue' ? 'cruise' : 'park', rationale: finding.summary });
      }
      if (finding.severity === 'HIGH' || finding.severity === 'CRITICAL') {
        await ctx.notify({ severity: finding.severity, message: finding.summary });
      }
    }
    run.summary = run.findings.length
      ? run.findings.map((f) => f.summary).join('; ')
      : 'All clear: no rule in the playbook fired.';
  }

  /** LLM mode: a bounded tool-calling loop over the specialist's tools. */
  async reason(agent, run, ctx) {
    const toolNames = [...new Set([...COMMON_TOOLS, ...agent.tools, 'apply_park_action', 'resolve_cruise_issue'])]
      .filter((t) => (t === 'resolve_cruise_issue' ? agent.allowedActions.includes('resolveCruiseIssue') : true))
      .filter((t) => (t === 'apply_park_action' ? agent.allowedActions.some((a) => a !== 'resolveCruiseIssue') : true));
    const tools = schemaFor(toolNames);

    const messages = [
      { role: 'system', content: this.systemPrompt(agent, run) },
      {
        role: 'user',
        content: [
          `You were dispatched because: ${run.reasons.join('; ')}.`,
          'Current status board:',
          JSON.stringify(clip(ctx.situation?.status?.lights?.map(({ key, status, reason }) => ({ key, status, reason })))),
          'Investigate with your tools, act only where the data justifies it, then reply with a short assessment (2-4 sentences) of what you found and did.',
        ].join('\n'),
      },
    ];

    for (let step = 0; step < config.harness.maxSteps; step += 1) {
      if (run.tokens.in + run.tokens.out >= config.harness.maxTokensPerRun) {
        run.steps.push({ type: 'budget', at: new Date().toISOString(), detail: 'token budget reached' });
        break;
      }
      const res = await this.ai.complete(messages, { tools, temperature: 0.2, maxTokens: 900 });
      run.tokens.in += res.usage?.prompt_tokens || 0;
      run.tokens.out += res.usage?.completion_tokens || 0;

      if (!res.toolCalls.length) {
        run.summary = res.content.trim();
        run.steps.push({ type: 'answer', at: new Date().toISOString(), detail: run.summary });
        return;
      }

      messages.push({ role: 'assistant', content: res.content || null, tool_calls: res.toolCalls });
      if (res.content) run.steps.push({ type: 'thought', at: new Date().toISOString(), detail: res.content });

      for (const call of res.toolCalls) {
        let args = {};
        try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
        const name = call.function?.name;
        const result = await callTool(name, args, ctx, toolNames);
        run.steps.push({
          type: 'tool', at: new Date().toISOString(), tool: name, args,
          result: summarise(result),
        });
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      }
    }
    run.summary = run.summary || 'Stopped at the step budget before a final assessment.';
  }

  systemPrompt(agent, run) {
    return [
      `You are the ${agent.name} specialist in a theme park operations team, coordinated by an orchestrator.`,
      `Mission: ${agent.mission}`,
      `Your rule-based detectors (call them with run_detector): ${agent.detectors.join(', ')}.`,
      `Actions you may propose: ${agent.allowedActions.join(', ')}.`,
      `Your current mode is "${run.mode}". Every action is checked by policy: low-risk actions may execute immediately,`,
      'higher-risk ones wait for a human, and some are refused. The tool result tells you which — do not retry a refused action.',
      'Check active_controls before acting so you do not duplicate a measure already in force.',
      'Ground every action in figures you retrieved. If nothing needs doing, say so and take no action.',
      'Never invent data. Prefer one well-targeted action to several speculative ones.',
    ].join('\n');
  }

  // -------------------------------------------------------------------------
  // Actions: policy, execution, approvals
  // -------------------------------------------------------------------------

  async propose(agent, run, proposal) {
    const { kind, rationale = '', ...rest } = proposal;
    const action = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    if (!action.type) return { decision: 'block', reason: 'no action type given' };

    const verdict = this.policy.decide(agent, action);
    const record = {
      id: newId('prop'),
      at: new Date().toISOString(),
      kind: kind || 'park',
      action,
      rationale,
      ...verdict,
      result: null,
      approvalId: null,
    };

    agent.stats.proposals += 1;
    if (verdict.decision === 'execute') {
      record.result = await this.execute(agent.id, action);
      if (!record.result.error) {
        this.policy.recordExecution(agent.id, action);
        agent.stats.executed += 1;
      }
    } else if (verdict.decision === 'approve') {
      // A persistent condition re-proposes the same action every cycle; one
      // pending request per agent, action and target is enough for a person.
      const existing = this.store.listApprovals({ status: 'pending' }).find((x) => x.agentId === agent.id
        && x.action?.type === action.type && targetOf(x.action) === verdict.target);
      if (existing) {
        record.approvalId = existing.id;
        record.reason = `already awaiting approval (${existing.id})`;
        record.duplicate = true;
      } else {
        const approval = this.requestApproval(agent, run, action, rationale, verdict);
        record.approvalId = approval.id;
        agent.stats.approvalsRequested += 1;
      }
    } else if (verdict.decision === 'block') {
      agent.stats.blocked += 1;
    }

    run.proposals.push(record);
    this.store.event('proposal', {
      agentId: agent.id, runId: run.id, cycleId: run.cycleId,
      action: action.type, target: verdict.target, risk: verdict.risk,
      decision: verdict.decision, reason: verdict.reason, rationale,
      outcome: record.result?.outcome || record.result?.error || null,
    });

    return {
      decision: record.decision,
      reason: record.reason,
      ...(record.result ? { result: record.result } : {}),
      ...(record.approvalId ? { approvalId: record.approvalId, note: 'queued for a human operator' } : {}),
    };
  }

  async execute(agentId, action) {
    try {
      if (action.type === 'resolveCruiseIssue') {
        const res = await this.generator.resolveCruiseIssue(action.issueId, `agent:${agentId}`);
        return { executed: true, resolved: res?.resolved ?? true };
      }
      const res = await this.generator.applyAction(action, `agent:${agentId}`);
      return {
        executed: true,
        diceRoll: res.diceRoll,
        outcome: res.outcome,
        revenueAmount: res.revenueAmount,
        controls: res.controls?.map((c) => c.controlType),
        ...(res.maintenanceResolved !== undefined ? { maintenanceResolved: res.maintenanceResolved } : {}),
      };
    } catch (err) {
      return { executed: false, error: err.message };
    }
  }

  /**
   * An action an operator chose, from an incident's playbook. A person decided,
   * so it executes without the agents' policy, but it is recorded in the same
   * audit trail with who asked and for which incident.
   */
  async operatorAction(action, { by = 'operator', incidentId = null } = {}) {
    if (!action || !action.type) throw Object.assign(new Error('no action type given'), { status: 400 });
    let result;
    try {
      const res = await this.generator.applyAction(action, `operator:${by}`);
      result = {
        executed: true,
        diceRoll: res.diceRoll,
        outcome: res.outcome,
        controls: res.controls?.map((c) => c.controlType),
        ...(res.maintenanceResolved !== undefined ? { maintenanceResolved: res.maintenanceResolved } : {}),
      };
    } catch (err) {
      result = { executed: false, error: err.message };
    }
    this.store.event('operator_action', {
      agentId: null, by, incidentId, action: action.type, target: targetOf(action), risk: riskOf(action.type),
      outcome: result.outcome || result.error || null,
    });
    return result;
  }

  requestApproval(agent, run, action, rationale, verdict) {
    const now = Date.now();
    const approval = {
      id: newId('apr'),
      status: 'pending',
      agentId: agent.id,
      agentName: agent.name,
      runId: run.id,
      cycleId: run.cycleId,
      action,
      rationale,
      risk: verdict.risk,
      reason: verdict.reason,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + config.harness.approvalTtlMs).toISOString(),
      decidedAt: null,
      decidedBy: null,
      note: null,
      result: null,
    };
    this.store.saveApproval(approval);
    if (verdict.risk === 'high' && this.notifier) {
      this.notifier.notify({
        agentName: agent.name, severity: 'HIGH',
        summary: `Approval needed: ${action.type}${action.area ? ` in ${action.area}` : ''} — ${rationale}`,
        actions: [], at: approval.createdAt,
      }).catch(() => {});
    }
    return approval;
  }

  async decideApproval(id, { approve, by = 'operator', note = null }) {
    const approval = this.store.getApproval(id);
    if (!approval) throw Object.assign(new Error(`Unknown approval "${id}"`), { status: 404 });
    if (approval.status !== 'pending') {
      throw Object.assign(new Error(`Approval is already ${approval.status}`), { status: 409 });
    }
    if (new Date(approval.expiresAt) < new Date()) {
      approval.status = 'expired';
      this.store.saveApproval(approval);
      throw Object.assign(new Error('Approval has expired'), { status: 409 });
    }

    approval.decidedAt = new Date().toISOString();
    approval.decidedBy = by;
    approval.note = note;
    if (approve) {
      approval.result = await this.execute(approval.agentId, approval.action);
      approval.status = approval.result.error ? 'failed' : 'executed';
      if (!approval.result.error) {
        this.policy.recordExecution(approval.agentId, approval.action);
        const agent = this.agents.get(approval.agentId);
        if (agent) agent.stats.executed += 1;
      }
    } else {
      approval.status = 'rejected';
    }
    this.store.saveApproval(approval);
    this.store.event('approval_decision', {
      agentId: approval.agentId, approvalId: id, action: approval.action.type,
      decision: approval.status, by, note,
    });
    return approval;
  }

  expireApprovals() {
    const now = new Date();
    for (const a of this.store.listApprovals({ status: 'pending' })) {
      if (new Date(a.expiresAt) < now) {
        a.status = 'expired';
        this.store.saveApproval(a);
      }
    }
  }

  async notifyOperators(agent, run, { severity = 'MEDIUM', message }) {
    const record = { agentId: agent.id, agentName: agent.name, severity, summary: message, actions: [], at: new Date().toISOString() };
    run.notifications.push({ severity, message, at: record.at });
    let delivered = false;
    if (this.notifier && (severity === 'HIGH' || severity === 'CRITICAL')) {
      delivered = await this.notifier.notify(record).then(() => true).catch(() => false);
    }
    this.store.event('notification', { agentId: agent.id, runId: run.id, severity, message, delivered });
    return { recorded: true, delivered };
  }

  // -------------------------------------------------------------------------
  // Briefing
  // -------------------------------------------------------------------------

  async brief(cycle, runs, situation) {
    const facts = {
      overall: situation.status?.overall,
      dispatched: cycle.dispatched.map((d) => `${d.name} (${d.reasons.join('; ')})`),
      results: runs.map((r) => ({
        agent: r.agentName, status: r.status, summary: r.summary,
        actions: r.proposals.map((p) => `${p.action.type}${p.target && p.target !== '*' ? ` @ ${p.target}` : ''}: ${p.decision}`),
      })),
      totals: cycle.totals,
    };

    if (this.llmActive && runs.length) {
      try {
        const res = await this.ai.complete([
          { role: 'system', content: 'You are the duty manager of a theme park operations centre. Write a 3-5 sentence shift briefing from the FACTS: overall status, what each specialist found, what was done, and what is waiting on a human. Plain prose, no headings, no invented figures.' },
          { role: 'user', content: `FACTS:\n${JSON.stringify(facts)}` },
        ], { temperature: 0.3, maxTokens: 400 });
        return { text: res.content.trim(), by: 'llm' };
      } catch { /* fall through to the deterministic briefing */ }
    }

    const parts = [`Status ${String(facts.overall || 'unknown').toUpperCase()}.`];
    if (!runs.length) parts.push('No specialist needed dispatching.');
    for (const r of runs) parts.push(`${r.agentName}: ${r.summary}`);
    const t = cycle.totals;
    if (t.proposals) {
      parts.push(`${t.executed} action(s) executed, ${t.approvals} awaiting approval, ${t.observed} observed only, ${t.blocked} refused by policy.`);
    }
    return { text: parts.join(' '), by: 'rules' };
  }

  // -------------------------------------------------------------------------
  // Management
  // -------------------------------------------------------------------------

  configureAgent(id, { enabled, mode } = {}, by = 'operator') {
    const agent = this.agents.get(id);
    if (!agent) throw Object.assign(new Error(`Unknown agent "${id}"`), { status: 404 });
    if (mode !== undefined && !MODES.includes(mode)) {
      throw Object.assign(new Error(`mode must be one of ${MODES.join(', ')}`), { status: 400 });
    }
    if (typeof enabled === 'boolean') agent.enabled = enabled;
    if (mode) agent.mode = mode;
    this.store.event('agent_config', { agentId: id, enabled: agent.enabled, mode: agent.mode, by });
    return this.describe(agent);
  }

  setPaused(paused, by = 'operator') {
    this.policy.paused = Boolean(paused);
    this.store.event('harness_pause', { paused: this.policy.paused, by });
    return this.status();
  }

  start() {
    if (this.running) return false;
    this.running = true;
    this.timer = setInterval(() => { this.cycle().catch(() => {}); }, config.agents.intervalMs);
    // First cycle shortly after boot rather than a full interval later.
    this.kickoff = setTimeout(() => { this.cycle({ trigger: 'startup' }).catch(() => {}); }, 15_000);
    console.log(`Agent harness started: ${this.agents.size} specialists, every ${config.agents.intervalMs / 1000}s, `
      + `${this.llmActive ? 'LLM reasoning' : 'rule playbooks'}${config.agents.dryRun ? ', observe-only (AGENT_DRY_RUN)' : ''}`);
    return true;
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.kickoff);
    this.timer = null;
    this.running = false;
    return true;
  }

  close() {
    this.stop();
    this.store.close();
  }

  describe(agent) {
    return {
      id: agent.id,
      name: agent.name,
      icon: agent.icon,
      mission: agent.mission,
      enabled: agent.enabled,
      mode: agent.mode,
      effectiveMode: this.policy.effectiveMode(agent),
      lights: agent.lights,
      tools: [...new Set([...COMMON_TOOLS, ...agent.tools])],
      detectors: agent.detectors.map((id) => ({ id, name: this.detectors.get(id)?.name, description: this.detectors.get(id)?.description })),
      allowedActions: agent.allowedActions.map((type) => ({ type, risk: riskOf(type) })),
      stats: agent.stats,
      lastRunAt: agent.lastRunAt,
      lastStatus: agent.lastStatus,
      lastSummary: agent.lastSummary,
    };
  }

  list() {
    return [...this.agents.values()].map((a) => this.describe(a));
  }

  status() {
    const pending = this.store.listApprovals({ status: 'pending' });
    const last = this.store.listCycles(1)[0] || null;
    return {
      running: this.running,
      paused: this.policy.paused,
      dryRun: config.agents.dryRun,
      engine: this.llmActive ? 'llm' : 'rules',
      model: this.llmActive ? this.ai.model || null : null,
      intervalMs: config.agents.intervalMs,
      defaultMode: config.harness.defaultMode,
      concurrency: config.harness.concurrency,
      guardrails: {
        actionsPerAgentPerHour: config.harness.actionsPerAgentPerHour,
        targetCooldownMs: config.harness.targetCooldownMs,
        approvalTtlMs: config.harness.approvalTtlMs,
        maxSteps: config.harness.maxSteps,
        maxTokensPerRun: config.harness.maxTokensPerRun,
      },
      persisted: Boolean(this.store.writer),
      persistError: this.store.persistError,
      cycleInFlight: Boolean(this.cycleInFlight),
      agents: this.agents.size,
      enabledAgents: [...this.agents.values()].filter((a) => a.enabled).length,
      pendingApprovals: pending.length,
      lastCycle: last && {
        id: last.id, startedAt: last.startedAt, status: last.status,
        dispatched: last.dispatched.length, totals: last.totals, briefing: last.briefing,
      },
    };
  }

  // -- compatibility with the ops overview (analytics/ops.js) ----------------

  report() {
    const s = this.status();
    return {
      running: s.running && !s.paused,
      agentCount: s.agents,
      enabled: s.enabledAgents,
      dryRun: s.dryRun || s.paused,
      intervalMs: s.intervalMs,
      totalTriggers: [...this.agents.values()].reduce((n, a) => n + a.stats.proposals, 0),
      historySize: this.store.runs.length,
      engine: s.engine,
      paused: s.paused,
      pendingApprovals: s.pendingApprovals,
    };
  }

  getHistory({ limit = 50, agentId = null } = {}) {
    return this.store.listRuns({ limit, agentId }).filter((r) => r.status !== 'running').map((r) => ({
      agentId: r.agentId,
      agentName: r.agentName,
      status: r.status === 'error' ? 'error' : (r.findings.length || r.proposals.length) ? 'triggered' : 'no_action',
      severity: r.severity,
      summary: r.summary,
      error: r.error,
      actions: r.proposals.map((p) => ({ action: p.action.type, decision: p.decision })),
      dryRun: r.mode === 'observe',
      at: r.startedAt,
    }));
  }
}

/** A short, display-sized summary of a tool result for the audit trail. */
function summarise(result) {
  if (result == null) return 'null';
  if (result.error) return `error: ${result.error}`;
  if (Array.isArray(result)) return `${result.length} row(s)`;
  if (Array.isArray(result.rows)) return `${result.rows.length} row(s)${result.truncated ? `, ${result.truncated} more` : ''}`;
  if (result.decision) return `${result.decision}: ${result.reason}`;
  if (result.summary) return result.summary;
  const text = JSON.stringify(result);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

module.exports = { AgentHarness, mapLimit };
