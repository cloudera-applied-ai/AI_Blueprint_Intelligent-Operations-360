'use strict';

/**
 * Harness memory: cycles, specialist runs, approvals and the audit trail.
 *
 * In memory, bounded, and optionally mirrored to an append-only JSONL file
 * (HARNESS_LOG_DIR) so the record survives a restart. The Application has no
 * database of its own to write to — in production it reads Impala — so a file
 * on a volume is the durable store, and it is replayed on boot.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIMITS = { cycles: 200, runs: 1000, events: 5000, approvals: 500 };
const FILE = 'harness.jsonl';

const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

class HarnessStore {
  constructor({ logDir = '' } = {}) {
    this.logDir = logDir;
    this.cycles = [];
    this.runs = [];
    this.events = [];
    this.approvals = new Map();
    this.writer = null;
    this.persistError = null;
  }

  /** Replay the log, then open it for appending. Never throws. */
  open() {
    if (!this.logDir) return { persisted: false };
    const file = path.join(this.logDir, FILE);
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      if (fs.existsSync(file)) {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          if (!line) continue;
          try { this.apply(JSON.parse(line), { replay: true }); } catch { /* skip a torn line */ }
        }
      }
      this.writer = fs.createWriteStream(file, { flags: 'a' });
      this.writer.on('error', (err) => { this.persistError = err.message; });
      return { persisted: true, file, restored: { cycles: this.cycles.length, approvals: this.approvals.size } };
    } catch (err) {
      this.persistError = err.message;
      return { persisted: false, error: err.message };
    }
  }

  close() {
    if (this.writer) this.writer.end();
    this.writer = null;
  }

  write(entry) {
    this.apply(entry);
    if (this.writer) this.writer.write(`${JSON.stringify(entry)}\n`);
  }

  apply(entry, { replay = false } = {}) {
    switch (entry.kind) {
      case 'cycle': upsertFront(this.cycles, entry.data, LIMITS.cycles); break;
      case 'run': upsertFront(this.runs, entry.data, LIMITS.runs); break;
      case 'approval': this.approvals.set(entry.data.id, entry.data); trimMap(this.approvals, LIMITS.approvals); break;
      case 'event': this.events.unshift(entry.data); if (this.events.length > LIMITS.events) this.events.length = LIMITS.events; break;
      default: if (!replay) throw new Error(`unknown store entry ${entry.kind}`);
    }
  }

  // -- writers -------------------------------------------------------------
  saveCycle(cycle) { this.write({ kind: 'cycle', data: cycle }); }
  saveRun(run) { this.write({ kind: 'run', data: run }); }
  saveApproval(approval) { this.write({ kind: 'approval', data: approval }); }

  event(type, data) {
    const ev = { id: newId('ev'), type, at: new Date().toISOString(), ...data };
    this.write({ kind: 'event', data: ev });
    return ev;
  }

  // -- readers -------------------------------------------------------------
  listCycles(limit = 20) { return this.cycles.slice(0, clampLimit(limit, 200)); }
  getCycle(id) { return this.cycles.find((c) => c.id === id) || null; }
  listRuns({ limit = 50, agentId = null } = {}) {
    const rows = agentId ? this.runs.filter((r) => r.agentId === agentId) : this.runs;
    return rows.slice(0, clampLimit(limit, 1000));
  }
  getRun(id) { return this.runs.find((r) => r.id === id) || null; }
  listEvents({ limit = 100, type = null, agentId = null } = {}) {
    let rows = this.events;
    if (type) rows = rows.filter((e) => e.type === type);
    if (agentId) rows = rows.filter((e) => e.agentId === agentId);
    return rows.slice(0, clampLimit(limit, 5000));
  }
  listApprovals({ status = null } = {}) {
    const rows = [...this.approvals.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return status ? rows.filter((a) => a.status === status) : rows;
  }
  getApproval(id) { return this.approvals.get(id) || null; }
}

function upsertFront(list, item, limit) {
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list.splice(i, 1);
  list.unshift(item);
  if (list.length > limit) list.length = limit;
}

function trimMap(map, limit) {
  if (map.size <= limit) return;
  // Drop the oldest decided approvals first; pending ones are kept.
  const decided = [...map.values()].filter((a) => a.status !== 'pending')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const a of decided.slice(0, map.size - limit)) map.delete(a.id);
}

function clampLimit(v, max) {
  return Math.min(Math.max(Number(v) || 20, 1), max);
}

module.exports = { HarnessStore, newId };
