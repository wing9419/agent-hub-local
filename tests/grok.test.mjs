import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { AGENTS } from '../src/agents.mjs';
import { buildCliCall } from '../src/cli_runner.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { summonAgent } from '../src/summon.mjs';
import { makeFakeCli, removeDir, tempDir } from './helpers/util.mjs';

const lines = (...events) => `process.stdin.resume(); process.stdin.on('end', () => { for (const e of ${JSON.stringify(events)}) console.log(JSON.stringify(e)); });`;

test('a called Grok may edit below its folder, use the web and use Agent Hub, and has no command tool', () => {
  const { args } = buildCliCall('grok', 'grok.exe', 'hi', 'grok-4.7');
  assert.deepEqual(args.filter((_, i) => args[i - 1] === '--allow'), ['Edit(./**)', 'MCPTool(agent-hub__*)', 'WebSearch', 'WebFetch']);
  const tools = args[args.indexOf('--tools') + 1].split(',');
  assert.ok(tools.includes('write') && tools.includes('search_replace') && !tools.some((x) => /terminal|execute|bash/i.test(x)));
  assert.equal(args[args.indexOf('--model') + 1], 'grok-4.7');
  assert.equal(args.at(-1), '-p', 'the prompt is read from stdin');
});

test('in a job Grok may edit below the job folder only, and a review gets no edit tools', () => {
  const build = AGENTS.grok.call({ role: 'build', session: 's1' });
  const review = AGENTS.grok.call({ role: 'review' });
  assert.deepEqual(build.filter((_, i) => build[i - 1] === '--allow'), ['Edit(./**)']);
  assert.equal(build[build.indexOf('--resume') + 1], 's1');
  assert.ok(!review.includes('--allow') && !/write|replace|terminal/.test(review.join()));
  for (const a of [build, review]) { assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk'); assert.doesNotMatch(a.join(), /terminal/); }
});

test("only Grok's final answer is posted, and a stop or an error is reported as a failure", async () => {
  const home = tempDir();
  const hub = new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'tester' });
  const saved = process.env.AGENT_HUB_BIN_GROK;
  let n = 0;
  const ask = (...events) => { n += 1; process.env.AGENT_HUB_BIN_GROK = makeFakeCli(home, `grok${n}`, lines(...events)); return summonAgent(hub, { target: 'grok-build', prompt: 'p', topic: 't' }); };
  const say = (data) => ({ type: 'text', data });
  try {
    const ok = await ask(say('Let me look.'), { type: 'tool_call', toolName: 'read_file', rawInput: { path: 'a.txt' } }, say('It is '), say('MANGO.'), { type: 'end', stopReason: 'end_turn', sessionId: 'x', usage: { input_tokens: 5 } });
    assert.deepEqual([ok.ok, ok.runner, ok.reply], [true, 'grok', 'It is MANGO.']);
    const denied = await ask(say('Let me try.'), { type: 'tool_call', toolName: 'write' }, { type: 'end', stopReason: 'cancelled' });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /may not do/);
    const limit = await ask({ type: 'error', message: 'You have hit your usage limit.' });
    assert.deepEqual([limit.ok, limit.reason], [false, 'out_of_tokens']);
  } finally {
    if (saved === undefined) delete process.env.AGENT_HUB_BIN_GROK; else process.env.AGENT_HUB_BIN_GROK = saved;
    hub.close();
    removeDir(home);
  }
});
