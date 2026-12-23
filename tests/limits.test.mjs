import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { callState, getUsage, loadLimits } from '../src/limits.mjs';
import { listRuns } from '../src/runs.mjs';
import { runDiscussion, summonAgent } from '../src/summon.mjs';
import { makeFakeCli, removeDir, runModule, srcUrl, startServer, tempDir, waitFor } from './helpers/util.mjs';

const settings = (home, values) => fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(values));
const open = (home) => new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'tester' });
const depthOf = (hub) => callState(hub).depth;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const answer = { runnerOverride: async () => 'ok\nCONSENSUS: NEEDS_DISCUSSION' };

test('the daily cap stops paid calls, and local Ollama does not count', async () => {
  const home = tempDir();
  settings(home, { daily_call_cap: 3 });
  const hub = open(home);
  try {
    assert.equal((await summonAgent(hub, { target: 'codex', prompt: 'p' }, answer)).ok, true);
    assert.equal((await summonAgent(hub, { target: 'ollama', prompt: 'p' }, answer)).ok, true);
    assert.equal(getUsage(hub).calls_left_today, 2);

    // Two calls are left: one full round, then a clean stop.
    const d = await runDiscussion(hub, { agents: ['codex', 'claude'], prompt: 'p', topic: 'd', max_rounds: 5 }, answer);
    assert.equal(d.ok, true);
    assert.equal(d.rounds_completed, 1);
    assert.match(d.ended_early, /limit of 3 calls/);
    assert.equal(d.transcript.length, 2);

    let called = false;
    const no = await summonAgent(hub, { target: 'claude', prompt: 'p', topic: 'capped' }, { runnerOverride: async () => { called = true; return 'x'; } });
    assert.equal(called, false);
    assert.equal(no.reason, 'limit');
    assert.match(hub.readMessages({ topic: 'capped' })[0].body, /resets at midnight/);
    const early = await runDiscussion(hub, { agents: ['codex', 'claude'], prompt: 'p' }, answer);
    assert.equal(early.ok, false);
    assert.equal((await summonAgent(hub, { target: 'ollama', prompt: 'p' }, answer)).ok, true);
    assert.equal(hub.getStatus().usage.calls_today, 3);

    hub.db.prepare("UPDATE agent_runs SET created_at = '2020-01-01T00:00:00.000Z'").run();
    assert.equal(getUsage(hub).calls_today, 0, 'yesterday does not count');
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('bad settings fall back to safe limits', () => {
  const home = tempDir();
  try {
    assert.equal(loadLimits(home).daily_call_cap, 60);
    settings(home, { daily_call_cap: 'lots', max_concurrent_calls: 999, max_call_depth: -5 });
    const l = loadLimits(home);
    assert.deepEqual([l.daily_call_cap, l.max_concurrent_calls, l.max_call_depth], [60, 10, 1]);
    fs.writeFileSync(path.join(home, 'settings.json'), '{oops');
    assert.equal(loadLimits(home).daily_call_cap, 60);
    assert.ok(loadLimits(home).problem);
  } finally {
    removeDir(home);
  }
});

test('separate processes cannot exceed the number of calls at once', async () => {
  const home = tempDir();
  settings(home, { max_concurrent_calls: 2 });
  const hub = open(home);
  try {
    const startAt = Date.now() + 900;
    const runs = await Promise.all([1, 2, 3, 4].map(() => runModule(`
      import { AgentHubDB } from ${JSON.stringify(srcUrl('db.mjs'))};
      import { summonAgent } from ${JSON.stringify(srcUrl('summon.mjs'))};
      const home = ${JSON.stringify(home)};
      const hub = new AgentHubDB({ homeDir: home, dbPath: home + '/hub.db' });
      while (Date.now() < ${startAt}) {}
      const r = await summonAgent(hub, { target: 'codex', prompt: 'p' }, { runnerOverride: () => new Promise((d) => setTimeout(() => d('ok'), 1500)) });
      console.log(r.ok ? 'ok' : r.reason);`).done));
    assert.deepEqual(runs.map((r) => r.out.trim()).sort(), ['limit', 'limit', 'ok', 'ok'], runs.map((r) => r.err).join(''));
    assert.equal(getUsage(hub).calls_today, 2, 'a refused call is not counted');
    assert.equal(getUsage(hub).active_calls, 0);
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('a called agent can call others, and the chain stops there', async () => {
  const home = tempDir();
  const hub = open(home);
  const saved = process.env.AGENT_HUB_BIN_CLAUDE;
  try {
    process.env.AGENT_HUB_BIN_CLAUDE = makeFakeCli(home, 'claude', "process.stdin.resume(); process.stdin.on('end', () => console.log('depth=' + process.env.AGENT_HUB_CALL_DEPTH));");
    assert.equal((await summonAgent(hub, { target: 'claude', prompt: 'p' })).reply, 'depth=1');
    process.env.AGENT_HUB_CALL_DEPTH = '1';
    assert.equal((await summonAgent(hub, { target: 'claude', prompt: 'p' })).reply, 'depth=2');
    process.env.AGENT_HUB_CALL_DEPTH = '2';
    await assert.rejects(summonAgent(hub, { target: 'codex', prompt: 'p' }, answer), (e) => e.code === 'too_deep');
    await assert.rejects(runDiscussion(hub, { agents: ['codex', 'claude'], prompt: 'p' }, answer), (e) => e.code === 'too_deep');
  } finally {
    delete process.env.AGENT_HUB_CALL_DEPTH;
    if (saved === undefined) delete process.env.AGENT_HUB_BIN_CLAUDE; else process.env.AGENT_HUB_BIN_CLAUDE = saved;
    hub.close();
    removeDir(home);
  }
});

test('the chain is followed from the calls under way when an app does not pass its environment on', async () => {
  const home = tempDir();
  const as = (name) => new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: name });
  const [claude, codex, grok] = ['claude-code', 'codex', 'grok'].map(as);
  const seen = [];
  const nest = (hub, target, inner) => summonAgent(hub, { target, prompt: 'p' }, { runnerOverride: async () => { await inner?.(); return 'ok'; } });
  try {
    await nest(claude, 'codex', async () => {
      seen.push(depthOf(claude), depthOf(codex));
      await nest(codex, 'grok', async () => {
        seen.push(depthOf(grok));
        await assert.rejects(nest(grok, 'claude'), (e) => e.code === 'too_deep');
        await assert.rejects(nest(grok, 'codex'), (e) => e.code === 'too_deep');
      });
    });
    assert.deepEqual(seen, [0, 1, 2]);
    assert.equal(depthOf(codex), 0, 'over when the calls are over');
    await runDiscussion(claude, { agents: ['claude', 'codex'], prompt: 'p', max_rounds: 1 }, { runnerOverride: async () => { seen.push(depthOf(claude)); return 'ok'; } });
    assert.deepEqual(seen.slice(3), [0, 0], 'the one who asks is not deep in its own discussion');
  } finally {
    for (const h of [claude, codex, grok]) h.close();
    removeDir(home);
  }
});

test('a discussion stops at its total time limit and keeps what it has', async () => {
  const home = tempDir();
  const hub = open(home);
  try {
    const t0 = Date.now();
    const res = await runDiscussion(hub, { agents: ['codex', 'claude'], prompt: 'p', topic: 'slow', max_rounds: 6 }, {
      timeLimitMs: 1500,
      runnerOverride: async () => { await new Promise((r) => setTimeout(r, 400)); return 'SLOW_ANSWER\nCONSENSUS: NEEDS_DISCUSSION'; },
    });
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(res.ok, true);
    assert.match(res.ended_early, /time limit/);
    assert.ok(res.transcript.length >= 2 && res.transcript.length < 12);
    assert.match(res.decision_message.body, /Ended early/);
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('cancelling from the dashboard stops the running program and keeps saved answers', async () => {
  const home = tempDir();
  const pidFile = path.join(home, 'claude.pid');
  const codex = makeFakeCli(home, 'codex', "process.stdin.resume(); process.stdin.on('end', () => console.log('CODEX_SAVED'));");
  const claude = makeFakeCli(home, 'claude', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const srv = await startServer(home, { AGENT_HUB_BIN_CODEX: codex, AGENT_HUB_BIN_CLAUDE: claude });
  try {
    const { data } = await srv.post('/api/discuss', { agents: ['codex', 'claude'], prompt: 'p', topic: 'c', background: true, sync: false });
    const pid = Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), { label: 'second agent to start' }));
    // Both start at the same time, so wait until Codex has answered.
    await waitFor(async () => (await srv.get(`/api/runs/${data.run_id}`)).run.turns.find((t) => t.target === 'codex')?.reply_saved, { label: 'the first answer' });
    await waitFor(async () => (await srv.get('/api/status')).usage.active_calls === 1, { label: 'one call left' });
    assert.equal((await srv.post(`/api/runs/${data.run_id}/cancel`, {})).status, 200);
    const run = await waitFor(async () => { const r = (await srv.get(`/api/runs/${data.run_id}`)).run; return r.status !== 'pending' ? r : null; }, { label: 'cancel' });
    assert.equal(run.status, 'cancelled');
    await waitFor(() => !alive(pid), { label: 'program to stop' });
    const msgs = (await srv.get('/api/messages?topic=c')).messages;
    assert.ok(msgs.some((m) => m.body.includes('CODEX_SAVED')));
    assert.ok(msgs.some((m) => m.body.includes('It was cancelled')));
    assert.equal((await srv.post(`/api/runs/${data.run_id}/cancel`, {})).status, 409);
    assert.equal((await srv.get('/api/status')).attention.filter((a) => a.type === 'failed_call').length, 0);
    const hub = open(home);
    assert.equal(listRuns(hub).length, 1);
    hub.close();
  } finally {
    await srv.stop();
    removeDir(home);
  }
});
