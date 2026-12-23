import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { AGENTS } from '../src/agents.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { setJobSettings } from '../src/jobs.mjs';
import { makeFakeCli, rawRequest, startServer, waitFor } from './helpers/util.mjs';
import { BUG, GOOD, lab, NODE } from './jobs_helper.mjs';

// One stand-in program that answers in each app's own output form.
const FAKE = `
import fs from 'node:fs';
let input = ''; for await (const c of process.stdin) input += c;
const builds = /You are building/.test(input);
const byText = /in exactly this form/.test(input);
let text = 'Looks right.\\nVERDICT: APPROVE';
if (builds) text = byText ? ${JSON.stringify(`<<<<<<< src/add.mjs\n${BUG}=======\n${GOOD}>>>>>>>`)} : 'Fixed.';
if (builds && !byText) fs.writeFileSync('src/add.mjs', ${JSON.stringify(GOOD)});
const out = (o) => console.log(JSON.stringify(o));
if (process.argv.includes('exec')) { out({ type: 'thread.started', thread_id: 't1' }); out({ type: 'item.completed', item: { type: 'agent_message', text } }); out({ type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 400, output_tokens: 50 } }); }
else if (process.argv.at(-2) === '-p' && process.argv.at(-1) === '') out({ event: { }, conversation_id: 'c1', response: text, usage: { input_tokens: 500, cache_read_tokens: 400, output_tokens: 50 } });
else if (process.argv.includes('stream-json')) out({ type: 'result', session_id: 's1', result: text, usage: { input_tokens: 500, cache_read_input_tokens: 400, output_tokens: 50 } });
else if (process.argv.includes('streaming-json')) { out({ type: 'text', data: text }); out({ type: 'end', stopReason: 'end_turn', sessionId: 'g1', usage: { input_tokens: 500, cache_read_input_tokens: 400, output_tokens: 50 } }); }
else console.log(text);
`;

test('The same job works with every agent on the list in both roles, and only the dashboard can accept it', () => lab(async (t) => {
  const bin = path.join(t.root, 'bin');
  fs.mkdirSync(bin);
  const ids = Object.keys(AGENTS);
  for (const a of Object.values(AGENTS)) if (a.bin) makeFakeCli(bin, a.bin, FAKE);
  const ollama = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const text = /You are building/.test(body) ? `<<<<<<< src/add.mjs\n${BUG}=======\n${GOOD}>>>>>>>` : 'VERDICT: APPROVE';
      res.end(JSON.stringify(req.url === '/api/tags' ? { models: [{ name: 'm' }] } : { message: { content: text }, model: 'm' }));
    });
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const hub = new AgentHubDB({ dbPath: path.join(t.home, 'hub.db'), homeDir: t.home, agentName: 'tester' });
  for (const id of ids) hub.setSyncMeta(`agent_trial:${id}`, JSON.stringify({ ok: true, way: AGENTS[id].edits }));
  setJobSettings(hub, { project: 'demo', test_command: `${NODE} test.mjs` });
  hub.close();
  const srv = await startServer(t.home, { AGENT_HUB_DEVICE_ID: t.hub.device.deviceId, PATH: `${bin}${path.delimiter}${process.env.PATH}`, OLLAMA_URL: `http://127.0.0.1:${ollama.address().port}` });
  const press = (url, body = {}, headers = { 'sec-fetch-site': 'same-origin', origin: srv.base }) => rawRequest(srv.port, { method: 'POST', path: url, headers: { host: `127.0.0.1:${srv.port}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    const jobs = [];
    for (const [i, builder] of ids.entries()) {
      const { data } = await srv.post('/api/jobs', { project_slug: 'demo', title: `By ${builder}`, request: 'add() must add.', files: ['src/add.mjs'], builder, reviewer: ids[(i + 1) % ids.length], agent: 'codex' });
      jobs.push(data.job.id);
    }
    await waitFor(async () => (await srv.get('/api/jobs')).jobs.every((j) => ['waiting', 'stuck'].includes(j.status)), { timeoutMs: 90000, everyMs: 500, label: 'all jobs' });
    const list = (await srv.get('/api/jobs')).jobs;
    assert.deepEqual(list.map((j) => [j.title, j.status, j.message]).sort(), ids.map((i) => [`By ${i}`, 'waiting', '']).sort());
    for (const j of list) assert.equal(j.tokens_unknown || j.tokens > 0, true);
    for (const action of ['accept', 'reject', 'undo', 'stop', 'retry']) assert.equal((await press(`/api/jobs/${jobs[0]}/${action}`, {}, {})).status, 403, action);
    assert.equal((await press('/api/jobs/settings', { project: 'demo', auto_accept: true }, {})).status, 403);
    assert.equal(t.code(), BUG);
    assert.match((await srv.get(`/api/jobs/${jobs[0]}/diff`)).diff, /\+export const add = \(a, b\) => a \+ b;/);
    const done = await press(`/api/jobs/${jobs[0]}/accept`);
    assert.equal(done.status, 200, done.text);
    assert.equal(t.code(), GOOD);
  } finally {
    await srv.stop();
    ollama.close();
  }
}));
