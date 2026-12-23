import fs from 'node:fs';
import { getUsage } from './limits.mjs';

// When jobs start. Everything here is decided by the hub itself, without asking an agent.
export const WORKING = ['queued', 'building', 'testing', 'reviewing'];
const HOURS = 3600000;
const MIN_DISK = 3e9;

const rows = (hub, sql, ...args) => hub.db.prepare(`SELECT * FROM jobs ${sql}`).all(...args).map((r) => ({ ...r, data: JSON.parse(r.data_json) }));

export const getOptions = (hub) => ({ parallel: 1, night_tokens: 1000000, paused: '', fails: 0, ...JSON.parse(hub.getSyncMeta('jobs_options', '{}')) });
export function setOptions(hub, { parallel, night_tokens: night, paused, fails } = {}) {
  const o = getOptions(hub);
  const whole = (v, min, max, old) => (Number.isFinite(Number(v)) && v !== '' && v !== undefined ? Math.min(max, Math.max(min, Math.round(Number(v)))) : old);
  const next = { parallel: whole(parallel, 1, 3, o.parallel), night_tokens: whole(night, 10000, 1e9, o.night_tokens), paused: paused ?? o.paused, fails: fails ?? o.fails };
  hub.setSyncMeta('jobs_options', JSON.stringify(next));
  return next;
}

// Two stuck jobs in a row usually have the same cause, so no new one is started until the user looks.
export function countResult(hub, ok) {
  const fails = ok ? 0 : getOptions(hub).fails + 1;
  setOptions(hub, fails >= 2 ? { fails: 0, paused: 'Two jobs in a row got stuck.' } : { fails });
}

const tokensSince = (hub, ms) => hub.db.prepare("SELECT tokens_json FROM job_events WHERE tokens_json != '' AND at > ?").all(new Date(Date.now() - ms).toISOString())
  .reduce((n, e) => { const t = JSON.parse(e.tokens_json); return n + t.fresh + t.out; }, 0);

// Why no new job starts now, or ''. Jobs that are already under way are finished.
export function holdReason(hub, freeBytes = () => { const s = fs.statfsSync(hub.homeDir); return s.bavail * s.bsize; }) {
  const o = getOptions(hub);
  if (o.paused) return o.paused;
  if (freeBytes() < MIN_DISK) return 'Less than 3 GB of disk space is free.';
  if (getUsage(hub).calls_left_today < 2) return "Today's limit for calls to agents is reached.";
  if (tokensSince(hub, 12 * HOURS) >= o.night_tokens) return `The limit of ${o.night_tokens.toLocaleString('en-US')} tokens in 12 hours is reached.`;
  return '';
}

// The jobs that may start or go on now, in order. Jobs that were in the middle of a step come first.
export function readyJobs(hub, running, sameTime, hold) {
  const busy = new Set([...running.values()].map((r) => r.project));
  const now = new Date().toISOString();
  const out = [];
  for (const j of rows(hub, `WHERE status IN (${WORKING.map(() => '?').join(', ')}) ORDER BY status = 'queued', created_at, rowid`, ...WORKING)) {
    if (running.has(j.id) || j.data.wait_until > now || (busy.has(j.project_id) && !sameTime(j.project_id))) continue;
    if (j.status === 'queued') {
      const before = j.data.after && hub.db.prepare('SELECT status FROM jobs WHERE id = ?').get(j.data.after)?.status;
      if (hold || j.data.start_at > now || (before && !['waiting', 'accepted'].includes(before))) continue;
    }
    busy.add(j.project_id);
    out.push(j.id);
  }
  return out;
}

export const dependents = (hub, id) => rows(hub, "WHERE status NOT IN ('accepted', 'rejected', 'stopped', 'undone')").filter((j) => j.data.after === id);

// What happened lately, for the morning. Made from the saved jobs, so it costs no tokens.
export function summary(hub, hours = 16) {
  const recent = rows(hub, "WHERE updated_at > ? AND status NOT IN ('draft', 'queued') ORDER BY updated_at", new Date(Date.now() - hours * HOURS).toISOString());
  const pick = (...s) => recent.filter((j) => s.includes(j.status)).map((j) => ({ id: j.id, title: j.title, why: j.message }));
  return { hours, accepted: pick('accepted'), waiting: pick('waiting'), stuck: pick('stuck'), stopped: pick('stopped'), left: rows(hub, "WHERE status = 'queued'").length, tokens: tokensSince(hub, hours * HOURS) };
}
