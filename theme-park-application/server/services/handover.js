'use strict';

/**
 * Shift handover: what the incoming shift needs to know, in one note.
 *
 * The facts are gathered here, deterministically: the domain lights, incidents
 * opened and resolved in the shift, what is still open and who has it, SLA
 * breaches, and maintenance falling due. With an LLM chosen on the Settings
 * page it writes the note from those facts; without one, or if it fails, the
 * same facts are laid out as a plain note, so a handover is always available.
 */

const operations = require('../analytics/operations');

const DOMAIN_LABEL = { safety: 'Safety', security: 'Security', maintenance: 'Maintenance', guestFlow: 'Guest flow' };

async function facts({ engine, generator, incidents, hours = 8, now = new Date() }) {
  const since = new Date(now.getTime() - hours * 3_600_000).toISOString();
  const cc = await operations.commandCenter(engine, { generator, now });
  const metrics = incidents.metrics({ hours });
  const shift = incidents.list({ since, limit: 500 });
  const active = incidents.list({ status: 'active', limit: 50 });
  return {
    shift: { from: since, to: now.toISOString(), hours },
    park: cc.live,
    domains: Object.values(cc.domains).map((d) => ({ domain: d.label, status: d.status, summary: d.reason })),
    incidents: {
      opened: metrics.total.opened,
      resolved: metrics.total.resolved,
      stillActive: metrics.total.active,
      unacknowledged: metrics.total.unacknowledged,
      ackBreaches: metrics.total.ackBreaches,
      resolveBreaches: metrics.total.resolveBreaches,
      mttaMinutes: metrics.total.mttaMinutes,
      mttrMinutes: metrics.total.mttrMinutes,
      byDomain: Object.fromEntries(Object.entries(metrics.domains).map(([k, m]) => [DOMAIN_LABEL[k] || k, {
        opened: m.opened, resolved: m.resolved, active: m.active,
      }])),
      notable: shift.filter((i) => i.severity === 'CRITICAL' || i.severity === 'HIGH').slice(0, 10).map((i) => ({
        id: i.id, severity: i.severity, title: i.title, where: i.area || i.zone, status: i.status,
        team: i.team, resolution: i.resolution,
      })),
    },
    openItems: active.slice(0, 15).map((i) => ({
      id: i.id, severity: i.severity, domain: DOMAIN_LABEL[i.domain] || i.domain, title: i.title,
      where: i.area || i.zone, status: i.status, team: i.team, owner: i.owner, ageMinutes: i.ageMinutes,
      slaBreached: i.slaState.resolveBreached,
    })),
    maintenanceDue: [...cc.maintenance.overdue, ...cc.maintenance.due24h].slice(0, 10).map((m) => ({
      alert: m.alertType, device: m.deviceId, where: m.area || m.zone, severity: m.severity, hoursUntil: m.hoursUntil,
    })),
  };
}

function plainNote(f) {
  const lines = [];
  const time = (iso) => iso.slice(11, 16);
  lines.push(`Shift handover, ${time(f.shift.from)} to ${time(f.shift.to)} UTC`);
  if (f.park) {
    lines.push(`Park ${f.park.isOpen ? 'open' : 'closed'}, ${f.park.activeVisitors} guests in park${f.park.weather ? `, ${f.park.weather.condition} ${f.park.weather.temperature}F` : ''}.`);
  }
  lines.push('');
  lines.push('Status');
  for (const d of f.domains) lines.push(`- ${d.domain}: ${d.status.toUpperCase()}. ${d.summary}.`);
  lines.push('');
  const i = f.incidents;
  lines.push(`Incidents: ${i.opened} opened, ${i.resolved} resolved, ${i.stillActive} still active (${i.unacknowledged} not acknowledged).`);
  if (i.mttaMinutes != null || i.mttrMinutes != null) {
    lines.push(`Average time to acknowledge ${i.mttaMinutes ?? '-'} min, to resolve ${i.mttrMinutes ?? '-'} min; ${i.ackBreaches + i.resolveBreaches} SLA breaches.`);
  }
  if (i.notable.length) {
    lines.push('');
    lines.push('Notable');
    for (const n of i.notable) lines.push(`- ${n.id} ${n.severity} ${n.title} (${n.where || 'unknown'}): ${n.status}${n.team ? `, ${n.team}` : ''}`);
  }
  if (f.openItems.length) {
    lines.push('');
    lines.push('Carry over');
    for (const o of f.openItems) {
      lines.push(`- ${o.id} ${o.severity} ${o.title} (${o.where || 'unknown'}), ${o.status}${o.team ? ` with ${o.team}` : ''}, ${o.ageMinutes} min old${o.slaBreached ? ', past SLA' : ''}`);
    }
  }
  if (f.maintenanceDue.length) {
    lines.push('');
    lines.push('Maintenance due');
    for (const m of f.maintenanceDue) {
      lines.push(`- ${m.alert} on ${m.device || 'asset'} (${m.where || 'back of house'}): ${m.hoursUntil < 0 ? `${Math.abs(m.hoursUntil)}h past predicted failure` : `due in ${m.hoursUntil}h`}`);
    }
  }
  return lines.join('\n');
}

async function handover({ engine, generator, incidents, ai, hours = 8, now = new Date() }) {
  const f = await facts({ engine, generator, incidents, hours, now });
  const base = { generatedAt: now.toISOString(), hours, facts: f };
  if (!ai || !ai.isConfigured()) return { ...base, source: 'template', note: plainNote(f) };
  try {
    const result = await ai.complete([
      {
        role: 'system',
        content: [
          'You write the shift handover for a theme park operations control room.',
          'Use only the FACTS. Lead with anything critical or past its SLA, then each domain in one line,',
          'then the items the incoming shift must pick up, by incident id, then maintenance falling due.',
          'Plain text with short headings and hyphen bullets. No emojis, no markdown tables, under 250 words.',
        ].join(' '),
      },
      { role: 'user', content: `FACTS:\n${JSON.stringify(f)}` },
    ], { temperature: 0.3, maxTokens: 700 });
    return { ...base, source: 'llm', model: result.model, note: result.content.trim() };
  } catch (err) {
    return { ...base, source: 'template', llmError: err.message, note: plainNote(f) };
  }
}

module.exports = { handover, facts, plainNote };
