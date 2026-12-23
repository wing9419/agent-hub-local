import { AGENTS } from './agents.mjs';
import { newId, nowIso } from './db.mjs';
import { restoreInfo } from './restore.mjs';
import { sanitizeText } from './secret_guard.mjs';
import { truncateMarked } from './text.mjs';

// Every call to another agent gets a row in agent_runs, from start to finish.
// The table is local to this device. Results and failures reach other devices through the board.

const HEARTBEAT_MS = 5000;
const CANCEL_CHECK_MS = 500;
const STALE_MS = 120000;

export const agentName = (t) => AGENTS[t]?.name || String(t || 'The agent');

const PATTERNS = [
  ['out_of_tokens', /usage limit|rate.?limit|quota|limit (?:has been )?reached|hit your limit|out of (?:tokens|credits|usage)|credit balance|insufficient (?:credits|funds|quota)|resource.?exhausted|too many requests|\b429\b/i],
  ['not_signed_in', /not (?:logged|signed) in|please (?:log|sign) ?in|run \/login|unauthori[sz]ed|authentication|invalid api key|\b401\b/i],
];

export function describeFailure(target, err) {
  const name = agentName(target);
  const kind = err?.kind || (err?.name === 'TimeoutError' ? 'timed_out' : err?.name === 'AbortError' ? 'cancelled' : 'crashed');
  const raw = [err?.stderr, err?.stdout].map((s) => String(s || '').trim()).filter(Boolean).join('\n');
  const detail = sanitizeText(errorSnippet(raw, err?.message)).text;
  if (kind === 'timed_out') return { status: 'timed_out', reason: 'timed_out', message: `${name} took too long and was stopped.`, detail: err?.message || '' };
  if (kind === 'cancelled') return { status: 'cancelled', reason: 'cancelled', message: `The call to ${name} was cancelled.`, detail: '' };
  if (kind === 'not_installed') return { status: 'failed', reason: 'not_installed', message: `${name} is not available on this PC.`, detail };
  if (kind === 'limit') return { status: 'failed', reason: 'limit', message: err.message, detail: '' };
  for (const [reason, re] of PATTERNS) {
    if (re.test(detail)) {
      return {
        status: 'failed',
        reason,
        message: reason === 'out_of_tokens' ? `${name} is out of tokens or has hit a usage limit.` : `${name} needs you to sign in again.`,
        detail,
      };
    }
  }
  return { status: 'failed', reason: kind === 'not_started' ? 'not_started' : 'crashed', message: `${name} stopped with an error.`, detail };
}

function errorSnippet(raw, fallback) {
  const text = String(raw || '').trim();
  if (!text) return String(fallback || 'Unknown error').slice(0, 800);
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^error\b|limit|quota|credit|unauthori|logged in|sign ?in|authenticat|\b429\b|\b401\b/i.test(l));
  if (lines.length > 0) return [...new Set(lines)].slice(-4).join(' | ').slice(0, 800);
  return text.length > 800 ? `...${text.slice(-797)}` : text;
}

export function startRun(hub, { kind, parentId = null, target = '', fromAgent = '', topic = '', taskId = '', projectSlug = '', round = null, messageId = null, hidden = false, label = '' }) {
  const id = newId('run');
  const ts = nowIso();
  hub.db.prepare(`
    INSERT INTO agent_runs (id, kind, parent_id, target, from_agent, topic, task_id, project_slug, round, request_message_id,
      hidden, label, status, host_pid, heartbeat_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
  `).run(id, kind, parentId, target, fromAgent, topic, taskId, projectSlug, round, messageId, hidden ? 1 : 0, label, process.pid, ts, ts);
  const stopper = new AbortController();
  let lastBeat = Date.now();
  // Cancel requests come through the database, so any hub process can stop a call that another one started.
  const beat = setInterval(() => {
    try {
      if (hub.db.prepare('SELECT cancel_requested FROM agent_runs WHERE id = ?').get(id)?.cancel_requested) stopper.abort();
      if (Date.now() - lastBeat >= HEARTBEAT_MS) {
        hub.db.prepare('UPDATE agent_runs SET heartbeat_at = ? WHERE id = ?').run(nowIso(), id);
        lastBeat = Date.now();
      }
    } catch {}
  }, CANCEL_CHECK_MS);
  beat.unref();
  return { id, startedAt: Date.now(), beat, signal: stopper.signal };
}

export function requestCancel(hub, id) {
  sweepInterruptedRuns(hub);
  return hub.db.prepare("UPDATE agent_runs SET cancel_requested = 1 WHERE id = ? AND status = 'pending'").run(String(id)).changes === 1;
}

export function saveRunReply(hub, run, { reply, body = '', truncated = false }) {
  hub.db.prepare('UPDATE agent_runs SET reply_text = ?, reply_body = ?, truncated = ? WHERE id = ?').run(reply, body, truncated ? 1 : 0, run.id);
}

export function finishRun(hub, run, { status = 'done', reason = '', message = '', detail = '', runner = '', replyMessageId = null } = {}) {
  clearInterval(run.beat);
  hub.db.prepare(`
    UPDATE agent_runs SET status = ?, reason = ?, message = ?, detail = ?, runner = CASE WHEN ? = '' THEN runner ELSE ? END,
      reply_message_id = COALESCE(?, reply_message_id), finished_at = ?, elapsed_ms = ?
    WHERE id = ?
  `).run(status, reason, message, truncateMarked(detail, 1000).text, runner, runner, replyMessageId, nowIso(), Date.now() - run.startedAt, run.id);
}

// Posts the saved replies of a discussion that are not on the board yet.
export function publishHeldReplies(hub, discussionId) {
  const rows = hub.db.prepare(`
    SELECT * FROM agent_runs WHERE parent_id = ? AND kind = 'turn' AND reply_body != '' AND reply_message_id IS NULL ORDER BY created_at, rowid
  `).all(discussionId);
  const posted = new Map();
  for (const row of rows) {
    // Posting and marking it as posted happen together, so a reply is never posted twice or lost in between.
    const msg = hub.tx(() => {
      const fresh = hub.db.prepare('SELECT reply_message_id FROM agent_runs WHERE id = ?').get(row.id);
      if (fresh?.reply_message_id) return null;
      const meta = JSON.parse(row.label || '{}');
      const { message } = hub.postMessage({
        topic: row.topic,
        task_id: row.task_id || undefined,
        project_slug: row.project_slug || undefined,
        from_agent: row.runner || row.target,
        to_agent: meta.peers || 'all',
        kind: meta.agreed ? 'review' : 'proposal',
        body: row.reply_body,
        reply_to_id: row.request_message_id || undefined,
      });
      hub.db.prepare('UPDATE agent_runs SET reply_message_id = ?, hidden = 0 WHERE id = ?').run(message.id, row.id);
      return message;
    });
    if (msg) posted.set(row.id, msg.id);
  }
  return posted;
}

export function postFailure(hub, { failure, topic, taskId = '', projectSlug = '', toAgent = 'all', replyToId = '', prefix = '' }) {
  return hub.postMessage({
    topic,
    task_id: taskId || undefined,
    project_slug: projectSlug || undefined,
    from_agent: 'agent-hub',
    to_agent: toAgent || 'all',
    kind: 'error',
    body: `${prefix}${failure.message}${failure.detail && failure.detail !== failure.message ? `\nDetails: ${failure.detail}` : ''}`,
    reply_to_id: replyToId || undefined,
  }).message;
}

function processIsAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

// A run stays "pending" if the hub process that owned it was closed or crashed. Mark those as interrupted.
export function sweepInterruptedRuns(hub) {
  const stale = new Date(Date.now() - STALE_MS).toISOString();
  const pending = hub.db.prepare("SELECT * FROM agent_runs WHERE status = 'pending' ORDER BY CASE kind WHEN 'turn' THEN 0 ELSE 1 END, created_at").all();
  const swept = [];
  for (const row of pending) {
    if (row.host_pid === process.pid && row.heartbeat_at > stale) continue;
    if (processIsAlive(row.host_pid) && row.heartbeat_at > stale) continue;
    const message = row.kind === 'discussion'
      ? 'This discussion was interrupted because Agent Hub closed before it finished.'
      : `The call to ${agentName(row.target)} was interrupted because Agent Hub closed before it finished.`;
    const res = hub.db.prepare("UPDATE agent_runs SET status = 'interrupted', reason = 'interrupted', message = ?, finished_at = ? WHERE id = ? AND status = 'pending'")
      .run(message, nowIso(), row.id);
    if (res.changes !== 1) continue; // Another hub process handled it.
    swept.push(row.id);
    if (row.kind === 'turn' || row.kind === 'job') continue; // Reported once, by its discussion or on the job's card.
    let kept = 0;
    if (row.kind === 'discussion') kept = publishHeldReplies(hub, row.id).size;
    postFailure(hub, {
      failure: { message: message + (kept ? ` ${kept} saved ${kept === 1 ? 'reply was' : 'replies were'} added to the board.` : ''), detail: '' },
      topic: row.topic, taskId: row.task_id, projectSlug: row.project_slug, toAgent: row.from_agent, replyToId: row.request_message_id,
    });
  }
  return swept;
}

function publicRun(row) {
  const { reply_text: reply, reply_body: _body, label: _label, hidden, truncated, host_pid: _pid, dispatched: _d, cancel_requested: cancel, ...rest } = row;
  return { ...rest, cancel_requested: Boolean(cancel), truncated: Boolean(truncated), reply_saved: Boolean(reply), reply_held_back: Boolean(reply && hidden) };
}

export function listRuns(hub, { status = '', limit = 20 } = {}) {
  sweepInterruptedRuns(hub);
  const max = Math.min(100, Math.max(1, Number(limit) || 20));
  const rows = status
    ? hub.db.prepare("SELECT * FROM agent_runs WHERE kind IN ('summon','discussion') AND status = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(status, max)
    : hub.db.prepare("SELECT * FROM agent_runs WHERE kind IN ('summon','discussion') ORDER BY created_at DESC, rowid DESC LIMIT ?").all(max);
  return rows.map((r) => getRun(hub, r.id));
}

export function getRun(hub, id) {
  const row = hub.db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(String(id));
  if (!row) return null;
  const turns = row.kind === 'discussion'
    ? hub.db.prepare('SELECT * FROM agent_runs WHERE parent_id = ? ORDER BY created_at, rowid').all(row.id).map(publicRun)
    : undefined;
  const restore = restoreInfo(hub, row.id);
  return { ...publicRun(row), ...(turns ? { turns } : {}), ...(restore ? { restore } : {}) };
}
