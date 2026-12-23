import fs from 'node:fs';
import path from 'node:path';

// Limits on calls to other agents. Change them in settings.json in the hub's data folder (usually ~/.agent-hub).
// There is deliberately no way to change them through the API, so an agent cannot raise its own limit.
const LIMITS = {
  daily_call_cap: { fallback: 60, min: 0, max: 1000 }, // Paid agents only. Local Ollama is free and not counted.
  max_concurrent_calls: { fallback: 3, min: 1, max: 10 },
  max_call_depth: { fallback: 2, min: 1, max: 3 }, // 2 = a called agent can call others, and those cannot call any further.
  discussion_time_limit_sec: { fallback: 900, min: 30, max: 7200 },
  max_calls_per_job: { fallback: 8, min: 2, max: 30 },
  max_build_rounds: { fallback: 3, min: 1, max: 10 },
  max_tokens_per_job: { fallback: 300000, min: 10000, max: 5000000 }, // New and written tokens. Text an agent only re-reads is counted apart.
};

export function loadLimits(homeDir) {
  let saved = {};
  let problem = '';
  try {
    const file = path.join(homeDir, 'settings.json');
    if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch {
    problem = 'settings.json could not be read, so the default limits are in use.';
  }
  const out = {};
  for (const [key, { fallback, min, max }] of Object.entries(LIMITS)) {
    const raw = process.env[`AGENT_HUB_${key.toUpperCase()}`] ?? saved[key];
    const n = raw === undefined || raw === null || raw === '' ? NaN : Number(raw);
    out[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
  }
  if (problem) out.problem = problem;
  return out;
}

// Optional: { "agent_models": { "claude": "..." } } in settings.json chooses the model for jobs and trials.
export function jobModel(homeDir, agent) {
  try { return String(JSON.parse(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8').replace(/^\uFEFF/, '')).agent_models?.[agent] || ''); } catch { return ''; }
}

export function callDepth() {
  return Math.max(0, parseInt(process.env.AGENT_HUB_CALL_DEPTH || '0', 10) || 0);
}

const plainName = (n) => String(n || '').toLowerCase().split(':')[0].replace(/-(?:cli|code|build)$/, '');

// Was this agent itself called, how deep in a chain of calls, and may it only read? Calls it makes follow the same rules.
// Claude passes the environment on to the hub. Codex and Grok do not, so for the others the calls under way are looked up too.
export function callState(hub) {
  const state = { depth: callDepth(), readOnly: process.env.AGENT_HUB_READ_ONLY === '1' };
  const me = plainName(hub.defaultAgent);
  if (me === 'claude') return state;
  const fresh = new Date(Date.now() - 120000).toISOString();
  for (const c of hub.db.prepare("SELECT target, depth, read_only FROM agent_runs WHERE dispatched = 1 AND status = 'pending' AND kind != 'job' AND heartbeat_at > ?").all(fresh)) {
    if (plainName(c.target) !== me) continue;
    state.depth = Math.max(state.depth, c.depth);
    state.readOnly ||= Boolean(c.read_only);
  }
  return state;
}

function startOfToday() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function getUsage(hub) {
  const limits = loadLimits(hub.homeDir);
  const callsToday = hub.db.prepare("SELECT COUNT(*) AS c FROM agent_runs WHERE dispatched = 1 AND target != 'ollama' AND created_at >= ?").get(startOfToday()).c;
  const fresh = new Date(Date.now() - 120000).toISOString();
  const activeCalls = hub.db.prepare("SELECT COUNT(*) AS c FROM agent_runs WHERE dispatched = 1 AND status = 'pending' AND heartbeat_at > ?").get(fresh).c;
  return { calls_today: callsToday, calls_left_today: Math.max(0, limits.daily_call_cap - callsToday), active_calls: activeCalls, ...limits };
}

// Checks the limits and takes a slot in one step, so parallel processes cannot slip past them. Returns '' or the reason.
export function takeCallSlot(hub, runId, target) {
  return hub.tx(() => {
    const u = getUsage(hub);
    if (target !== 'ollama' && u.calls_left_today <= 0) return 'daily';
    if (u.active_calls >= u.max_concurrent_calls) return 'busy';
    hub.db.prepare('UPDATE agent_runs SET dispatched = 1 WHERE id = ?').run(runId);
    return '';
  });
}

export function limitMessage(kind, limits) {
  if (kind === 'daily') return `Today's limit of ${limits.daily_call_cap} calls to other agents has been reached. It resets at midnight.`;
  if (kind === 'busy') return `${limits.max_concurrent_calls} calls to other agents are already running. Try again when one finishes.`;
  return 'This call would go too deep: an agent called by another called agent cannot call any further. This stops agents from calling each other in a loop.';
}
