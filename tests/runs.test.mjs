import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { CliError, runCliAgent } from '../src/cli_runner.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { describeFailure, getRun, listRuns, sweepInterruptedRuns } from '../src/runs.mjs';
import { runDiscussion, summonAgent } from '../src/summon.mjs';
import { makeFakeCli, removeDir, ROOT, startServer, tempDir, waitFor } from './helpers/util.mjs';

const open = (home) => new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'tester' });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('an agent that runs out of tokens leaves a clear record and a board message', async () => {
  const home = tempDir();
  const hub = open(home);
  const saved = process.env.AGENT_HUB_BIN_CODEX;
  try {
    process.env.AGENT_HUB_BIN_CODEX = makeFakeCli(home, 'codex', `
      process.stdin.resume(); process.stdin.on('end', () => { console.error('ERROR: You have hit your usage limit. Try again at 5 PM.'); process.exit(1); });`);
    const res = await summonAgent(hub, { target: 'codex', prompt: 'hello', topic: 'x', from_agent: 'claude' });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'failed');
    assert.equal(res.reason, 'out_of_tokens');
    assert.match(res.error, /Try again at 5 PM/);
    const [err, question] = hub.readMessages({ topic: 'x' });
    assert.equal(err.kind, 'error');
    assert.equal(err.to_agent, 'claude');
    assert.equal(err.reply_to_id, question.id);
    assert.match(err.body, /^Codex is out of tokens or has hit a usage limit\./);
    const run = listRuns(hub)[0];
    assert.equal(run.status, 'failed');
    assert.equal(run.reply_message_id, err.id);
  } finally {
    if (saved === undefined) delete process.env.AGENT_HUB_BIN_CODEX; else process.env.AGENT_HUB_BIN_CODEX = saved;
    hub.close();
    removeDir(home);
  }
});

test('failures are explained in plain words', () => {
  const r = (stderr) => describeFailure('claude', new CliError('exit 1', { stderr })).reason;
  assert.equal(r('Credit balance is too low'), 'out_of_tokens');
  assert.equal(r('HTTP 429 Too Many Requests'), 'out_of_tokens');
  assert.equal(r('Invalid API key · Please run /login'), 'not_signed_in');
  assert.equal(r('TypeError: x is undefined'), 'crashed');
  assert.equal(describeFailure('ollama', new DOMException('t', 'TimeoutError')).status, 'timed_out');
});

test('a timeout stops the whole process tree', async () => {
  const dir = tempDir();
  const pidFile = path.join(dir, 'grandchild.pid');
  const cli = makeFakeCli(dir, 'slow', `
    import { spawn } from 'node:child_process'; import fs from 'node:fs';
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid)); setInterval(() => {}, 1000);`);
  let pid = 0;
  try {
    await assert.rejects(runCliAgent(cli, [], { cwd: dir, timeoutMs: 2500 }), (e) => e.kind === 'timed_out');
    pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await waitFor(() => !alive(pid), { timeoutMs: 5000, label: 'grandchild to stop' });
  } finally {
    if (pid && alive(pid)) process.kill(pid);
    removeDir(dir);
  }
});

test('a discussion carries on without a failed agent and keeps every answer', async () => {
  const home = tempDir();
  const hub = open(home);
  const calls = [];
  try {
    const res = await runDiscussion(hub, { agents: ['codex', 'claude', 'ollama'], topic: 'd', prompt: 'Pick one.', max_rounds: 3, from_agent: 'user' }, {
      runnerOverride: async ({ target, round }) => {
        calls.push(`${round}:${target}`);
        if (target === 'codex') throw new CliError('exit 1', { stderr: 'usage limit reached' });
        if (target === 'ollama' && round === 1) {
          // Everyone answers at the same time. Claude's reply is saved as soon as it is in, but is not visible to peers.
          await waitFor(() => hub.db.prepare("SELECT 1 FROM agent_runs WHERE target = 'claude' AND reply_text != ''").get(), { label: 'the reply' });
          assert.equal(hub.readMessages({ topic: 'd' }).some((m) => m.body.includes('CLAUDE_R1')), false);
          const live = listRuns(hub)[0];
          assert.equal(live.status, 'pending');
          const turn = live.turns.find((t) => t.target === 'claude');
          assert.equal(turn.reply_saved && turn.reply_held_back, true);
          assert.equal(JSON.stringify(live).includes('CLAUDE_R1'), false);
          assert.match(hub.db.prepare('SELECT reply_text FROM agent_runs WHERE id = ?').get(turn.id).reply_text, /CLAUDE_R1/);
        }
        return round === 1 ? `${target.toUpperCase()}_R1 CONSENSUS: AGREED is too early.\nCONSENSUS: NEEDS_DISCUSSION` : 'Fine.\nCONSENSUS: AGREED';
      },
    });
    assert.deepEqual(calls, ['1:codex', '1:claude', '1:ollama', '2:claude', '2:ollama'], 'the failed agent is not called again');
    assert.equal(res.ok, true);
    assert.equal(res.partial, true);
    assert.equal(res.consensus_reached, false, 'one of the three never answered');
    assert.deepEqual(res.agreed_by, ['claude', 'ollama']);
    assert.match(res.decision_message.body, /Claude and Local Ollama agreed in round 2\/\d, but not everyone who was asked took part/);
    assert.equal(res.rounds_completed, 2);
    assert.equal(res.failures[0].reason, 'out_of_tokens');
    assert.match(res.decision_message.body, /Did not finish: Codex/);
    assert.ok(res.transcript.every((t) => t.message_id.startsWith('msg_')));
    assert.equal(hub.readMessages({ topic: 'd' }).filter((m) => m.kind === 'error').length, 1);
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('a discussion ends cleanly when too few agents are left', async () => {
  const home = tempDir();
  const hub = open(home);
  try {
    const one = await runDiscussion(hub, { agents: ['codex', 'claude'], topic: 'a', prompt: 'p', max_rounds: 4 }, {
      runnerOverride: async ({ target }) => { if (target === 'claude') throw new CliError('x', { kind: 'timed_out' }); return 'KEEP_ME\nCONSENSUS: AGREED'; },
    });
    assert.equal(one.ok, true);
    assert.equal(one.consensus_reached, false, 'one voice is not a consensus');
    assert.match(one.decision_message.body, /Ended early/);
    assert.ok(hub.readMessages({ topic: 'a' }).some((m) => m.body.includes('KEEP_ME')));

    const none = await runDiscussion(hub, { agents: ['codex', 'claude'], topic: 'b', prompt: 'p' }, { runnerOverride: async () => { throw new Error('boom'); } });
    assert.equal(none.ok, false);
    assert.equal(none.status, 'failed');
    assert.equal(listRuns(hub).find((r) => r.topic === 'b').status, 'failed');
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('cut-off text says so', async () => {
  const home = tempDir();
  const hub = open(home);
  try {
    const long = await summonAgent(hub, { target: 'codex', prompt: 'p', topic: 'long' }, { runnerOverride: async () => 'a'.repeat(20000) });
    assert.equal(long.truncated, true);
    assert.match(long.reply_message.body, /\[Cut short by Agent Hub: \d+ of 20000 characters kept\]$/);
    assert.ok(long.reply_message.body.length <= 12000);
    const post = hub.postMessage({ body: 'b'.repeat(17000) });
    assert.equal(post.truncated, true);
    assert.match(post.message.body, /of 17000 characters kept\]$/);
    assert.equal(hub.postMessage({ body: 'short' }).truncated, false);
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('a run left behind by a closed hub is marked interrupted once, and its saved replies are posted', async () => {
  const home = tempDir();
  const hub = open(home);
  const script = `
    import { AgentHubDB } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/db.mjs')).href)};
    import { runDiscussion } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/summon.mjs')).href)};
    const hub = new AgentHubDB({ homeDir: ${JSON.stringify(home)}, dbPath: ${JSON.stringify(path.join(home, 'hub.db'))}, agentName: 'child' });
    setInterval(() => {}, 1000);
    await runDiscussion(hub, { agents: ['codex', 'claude'], topic: 'crash', prompt: 'p' }, {
      runnerOverride: ({ target }) => target === 'codex' ? 'SAVED_BEFORE_CRASH' : (console.log('second'), new Promise(() => {})),
    });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    await waitFor(() => out.includes('second'), { label: 'second turn' });
    await waitFor(() => hub.db.prepare("SELECT 1 FROM agent_runs WHERE target = 'codex' AND status = 'done'").get(), { label: 'the first answer to be saved' }); // Both turns run at the same time.
    assert.equal(sweepInterruptedRuns(hub).length, 0, 'a live run is left alone');
    const gone = new Promise((r) => child.once('exit', r));
    child.kill();
    await gone;
    const swept = await waitFor(() => { const s = sweepInterruptedRuns(hub); return s.length ? s : null; }, { label: 'sweep' });
    assert.equal(swept.length, 2);
    assert.equal(sweepInterruptedRuns(hub).length, 0);
    const msgs = hub.readMessages({ topic: 'crash' });
    assert.equal(msgs.filter((m) => m.body.includes('SAVED_BEFORE_CRASH')).length, 1);
    assert.equal(msgs.filter((m) => /interrupted/.test(m.body)).length, 1);
    assert.equal(listRuns(hub)[0].status, 'interrupted');
  } finally {
    child.kill();
    hub.close();
    removeDir(home);
  }
});

test('the dashboard can start a call in the background and follow it', async () => {
  const home = tempDir();
  const fake = makeFakeCli(home, 'claude', "process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => console.log('BACKGROUND_REPLY'), 400));");
  const srv = await startServer(home, { AGENT_HUB_BIN_CLAUDE: fake });
  try {
    const started = await srv.post('/api/summon', { target: 'claude', prompt: 'hi', topic: 'bg', background: true });
    assert.equal(started.status, 202);
    assert.match(started.data.run_id, /^run_/);
    assert.equal((await srv.get(`/api/runs/${started.data.run_id}`)).run.status, 'pending');
    const run = await waitFor(async () => {
      const r = (await srv.get(`/api/runs/${started.data.run_id}`)).run;
      return r.status !== 'pending' && r.reply_message_id ? r : null;
    }, { label: 'background reply' });
    assert.equal(run.status, 'done');
    assert.ok((await srv.get('/api/messages?topic=bg')).messages.some((m) => m.body === 'BACKGROUND_REPLY'));
    assert.equal(getRun(open(home), 'missing'), null);
  } finally {
    await srv.stop();
    removeDir(home);
  }
});
