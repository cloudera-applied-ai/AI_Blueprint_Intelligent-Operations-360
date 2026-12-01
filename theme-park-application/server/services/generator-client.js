'use strict';

/**
 * Client for the Data Generator's live API.
 *
 * Two things only the generator can answer: the sub-5-second live state (which
 * Impala cannot serve, because Iceberg commits batch to minutes), and the agent
 * control plane.
 *
 * This replaces an in-process call. In the original, the agent system reached
 * straight into `parkSimulator.handleAgentAction()`; once the two halves are
 * separate services that call cannot exist, so it becomes an HTTP POST and the
 * generator persists the effect to park_operational_state.
 */

const config = require('../config');

class GeneratorClient {
  constructor({
    baseUrl = config.generator.baseUrl,
    token = config.generator.token,
    timeoutMs = config.generator.timeoutMs,
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.stats = { requests: 0, errors: 0, lastError: null };
  }

  /** Point at another generator (the Settings page saved a new URL or token). */
  configure({ baseUrl, token }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  async request(path, { method = 'GET', body = null, headers = {}, token = this.token } = {}) {
    const url = `${this.baseUrl}${path}`;
    // AbortController rather than relying on the default socket timeout: a
    // generator that accepts the connection and then stalls would otherwise
    // hang the dashboard request behind it.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    this.stats.requests += 1;
    try {
      const res = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          Accept: 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });

      const text = await res.text();
      let payload = null;
      if (text) {
        try { payload = JSON.parse(text); } catch { payload = { raw: text }; }
      }

      if (!res.ok) {
        const err = new Error(`Generator ${method} ${path} -> ${res.status}`);
        err.status = res.status;
        err.payload = payload;
        throw err;
      }
      return payload;
    } catch (err) {
      this.stats.errors += 1;
      this.stats.lastError = { at: new Date().toISOString(), message: err.message };
      if (err.name === 'AbortError') {
        throw new Error(`Generator ${method} ${path} timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  // --- reads ---------------------------------------------------------------

  health() { return this.request('/health'); }
  liveState() { return this.request('/api/live/state'); }
  stats_() { return this.request('/api/stats'); }
  recentMovements(minutes = 10, limit = 100) {
    return this.request(`/api/live/movements?minutes=${Number(minutes)}&limit=${Number(limit)}`);
  }
  activeVisitors(limit = 500) {
    return this.request(`/api/live/visitors?limit=${Number(limit)}`);
  }
  currentWeather() { return this.request('/api/live/weather'); }
  operationalState(controlType = null) {
    const q = controlType ? `?controlType=${encodeURIComponent(controlType)}` : '';
    return this.request(`/api/live/operational-state${q}`);
  }
  cruiseFleet() { return this.request('/api/live/cruise/fleet'); }
  actionTypes() { return this.request('/api/control/actions'); }

  // --- writes --------------------------------------------------------------

  /**
   * Apply an agent action. `agentId` is sent as x-agent-id so the generator can
   * attribute the resulting control rows and revenue adjustment.
   */
  applyAction(action, agentId = 'operator') {
    return this.request('/api/control/actions', {
      method: 'POST',
      body: action,
      headers: { 'x-agent-id': agentId },
    });
  }

  admitVisitors(count) {
    return this.request('/api/control/visitors/admit', { method: 'POST', body: { count } });
  }

  startSimulation() { return this.request('/api/control/simulation/start', { method: 'POST' }); }
  stopSimulation() { return this.request('/api/control/simulation/stop', { method: 'POST' }); }
  resetSimulation() { return this.request('/api/control/simulation/reset', { method: 'POST' }); }
  advanceWeather() { return this.request('/api/control/weather/advance', { method: 'POST' }); }

  /** Send a field team to an incident; the generator names who goes. */
  dispatchTeam({ incidentId, team, zone = null, area = null, severity = 'MEDIUM' }, by = 'operator') {
    return this.request('/api/control/dispatch', {
      method: 'POST',
      body: { incidentId, team, zone, area, severity },
      headers: { 'x-agent-id': `operator:${by}` },
    });
  }

  fieldState() { return this.request('/api/live/field'); }

  resolveCruiseIssue(issueId, resolvedBy = 'operator') {
    return this.request(`/api/control/cruise/issues/${encodeURIComponent(issueId)}/resolve`, {
      method: 'POST', body: { resolvedBy },
    });
  }

  /** Reachability, for the health endpoint. Never throws. */
  async probe() {
    try {
      const health = await this.health();
      return { reachable: true, status: health.status, simulation: health.simulation };
    } catch (err) {
      return { reachable: false, error: err.message };
    }
  }

  report() {
    return { baseUrl: this.baseUrl, ...this.stats };
  }
}

module.exports = { GeneratorClient };
