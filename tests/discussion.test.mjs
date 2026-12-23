import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { runDiscussion, summonAgent } from '../src/summon.mjs';
import { removeDir, tempDir } from './helpers/util.mjs';

async function withHub(fn) {
  const home = tempDir();
  const hub = new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'claude-code' });
  const folder = path.join(home, 'project');
  fs.mkdirSync(path.join(folder, 'src'), { recursive: true });
  hub.upsertProject({ slug: 'p', name: 'P', local_path: folder });
  try { await fn(hub, folder); } finally { hub.close(); removeDir(home); }
}

test('first answers are collected together and never count as agreement', () => withHub(async (hub) => {
  let running = 0;
  let most = 0;
  const rounds = [];
  const runnerOverride = async ({ round, prompt }) => {
    rounds.push(round);
    running += 1;
    most = Math.max(most, running);
    await new Promise((r) => setTimeout(r, 60));
    running -= 1;
    assert.equal(prompt.includes('CONSENSUS: AGREED'), round > 1, 'a verdict is only asked for once there is something to agree with');
    return 'Looks right.\nCONSENSUS: AGREED';
  };
  const res = await runDiscussion(hub, { agents: ['codex', 'claude', 'antigravity'], topic: 't', prompt: 'p', max_rounds: 3 }, { runnerOverride });
  assert.equal(most, 3);
  assert.deepEqual(rounds, [1, 1, 1, 2, 2, 2]);
  assert.equal(res.consensus_reached, true);
  assert.equal(res.rounds_completed, 2);
  assert.equal(res.calls_left_today, 54);

  const single = await runDiscussion(hub, { agents: ['codex', 'claude'], topic: 'one', prompt: 'p', max_rounds: 1 }, { runnerOverride });
  assert.equal(single.ok, true);
  assert.equal(single.consensus_reached, false);
  assert.match(single.decision_message.body, /not seen each other's answers, so this is not a consensus/);

  const heard = {};
  const open = await runDiscussion(hub, { agents: ['codex', 'claude'], topic: 'open', prompt: 'p', max_rounds: 1, blind: false }, { runnerOverride: async ({ target, prompt }) => { heard[target] = prompt; return `SAID_BY_${target}\nCONSENSUS: AGREED`; } });
  assert.ok(heard.claude.includes('SAID_BY_codex'), 'later speakers hear the earlier ones');
  assert.equal(open.consensus_reached, false, 'the first to speak had nothing to agree with');
  assert.deepEqual(open.transcript.map((t) => t.independent), [true, false]);
}));

test("a woken agent gets the user's exact words, and long threads still fit", () => withHub(async (hub) => {
  const task = hub.createTask({ title: 'T', project_slug: 'p', user_instruction: 'keep it SIMPLE please' }).task;
  for (let i = 0; i < 12; i += 1) hub.postMessage({ topic: 'long', task_id: task.id, body: `MESSAGE_${i} ${'x'.repeat(5000)}` });
  let seen = '';
  const res = await summonAgent(hub, { target: 'antigravity', topic: 'long', task_id: task.id, prompt: 'QUESTION' }, { runnerOverride: async ({ prompt }) => { seen = prompt; return 'ok'; } });
  assert.equal(res.ok, true);
  assert.equal(res.calls_left_today, 59);
  assert.match(seen, /exact words[\s\S]*<HUB-DATA-\w+ user instruction>\nkeep it SIMPLE please/);
  assert.ok(seen.length <= 28000, `${seen.length}`);
  assert.ok(seen.includes('MESSAGE_11') && !seen.includes('MESSAGE_0 '), 'the newest messages are kept');
  assert.match(seen, /older messages were left out/);
  assert.ok(seen.trimEnd().endsWith('QUESTION'));
}));

test('files can be sent along, but only safe ones from inside the project', () => withHub(async (hub, folder) => {
  fs.writeFileSync(path.join(folder, 'src', 'a.mjs'), ['one', 'two', 'const password = "hunter2x";', 'four'].join('\r\n'));
  fs.writeFileSync(path.join(folder, 'src', 'big.txt'), 'long line of text\n'.repeat(3000));
  fs.writeFileSync(path.join(folder, '.env'), 'X=1');
  fs.writeFileSync(path.join(folder, 'pic.bin'), Buffer.from([1, 0, 2]));
  fs.writeFileSync(path.join(folder, '..', 'outside.txt'), 'secret plans');
  const prompts = {};
  const ask = (target, files, extra = { project_slug: 'p' }) => summonAgent(hub, { target, topic: 'f', prompt: 'Q', files, ...extra }, { runnerOverride: async ({ prompt }) => { prompts[target] = prompt; return 'ok'; } });

  const res = await ask('codex', ['src/a.mjs:2-3', 'src/big.txt']);
  assert.match(prompts.codex, /file src\/a\.mjs:2-3>\n2\| two\n3\| const password = "\[REDACTED_SECRET\]";/);
  assert.ok(!prompts.codex.includes('hunter2x') && !prompts.codex.includes('4| four'));
  assert.match(prompts.codex, /3000\| long line of text/);
  assert.match(res.posted_request.body, /\(Files attached: src\/a\.mjs:2-3, src\/big\.txt\)/);

  await ask('antigravity', ['src/a.mjs:2-3', 'src/big.txt']);
  assert.match(prompts.antigravity, /file src\/a\.mjs:2-3>\n2\| two/, 'what fits is sent');
  assert.match(prompts.antigravity, /Open them yourself[\s\S]*:\n- src\/big\.txt/, 'the rest is listed');
  await ask('ollama', ['src/a.mjs:2-3', 'src/big.txt']);
  assert.match(prompts.ollama, /long line of text[\s\S]*Cut short by Agent Hub/);
  assert.ok(prompts.ollama.length < 40000);

  const before = hub.readMessages({ topic: 'f' }).length;
  for (const bad of ['../outside.txt', path.join(folder, '..', 'outside.txt'), '.env', 'pic.bin', 'src', 'nope.js', 'src/a.mjs:9-12']) {
    await assert.rejects(ask('codex', [bad]), (e) => e.code === 'bad_file', bad);
  }
  await assert.rejects(ask('codex', ['src/a.mjs'], {}), /project_slug/);
  assert.equal(hub.readMessages({ topic: 'f' }).length, before, 'nothing is posted when a file is refused');
}));
