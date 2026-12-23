import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { suite, test } from 'node:test';
import { buildCliCall } from '../src/cli_runner.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { callState } from '../src/limits.mjs';
import { putBack, restoreInfo } from '../src/restore.mjs';
import { getRun } from '../src/runs.mjs';
import { runDiscussion, summonAgent } from '../src/summon.mjs';
import { removeFolder } from '../src/worktree.mjs';
import { rawRequest, startServer, tempDir } from './helpers/util.mjs';

const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
async function lab(fn, { git = true, crlf = false } = {}) {
  const home = fs.realpathSync.native(tempDir());
  const dir = path.join(home, 'project ünï');
  fs.mkdirSync(dir);
  const file = (name) => path.join(dir, name);
  const put = (name, body) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), body); };
  const get = (name) => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'latin1') : null);
  if (git) {
    sh(dir, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.name', 'T'], ['user.email', 't@localhost'], ['core.autocrlf', String(crlf)]]) sh(dir, 'config', k, v);
    put('saved.txt', 'one\r\ntwo\r\n'); put('open.txt', 'old\n'); put('gone.txt', 'keep me\n'); put('.gitignore', 'secret.env\n');
    sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'start');
  }
  const hub = new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'tester' });
  hub.upsertProject({ slug: 'p', name: 'P', local_path: dir });
  const call = (work, extra = {}) => summonAgent(hub, { target: 'codex', project_slug: 'p', prompt: 'x', topic: 't', ...extra }, { runnerOverride: async (c) => { await work?.(c); return 'Done.'; } });
  try { await fn({ home, dir, hub, put, get, file, call }); } finally { hub.close(); await removeFolder(home); }
}
const paths = (res) => (res.files_changed || []).map((f) => `${f.status} ${f.path}`).sort();

suite('Restore points', { concurrency: 4 }, () => {
for (const crlf of [false, true]) {
  test(`unsaved work an agent overwrites comes back byte for byte, and Git itself is not touched (autocrlf ${crlf})`, () => lab(async ({ dir, hub, put, get, call }) => {
    put('open.txt', 'my unsaved work\r\nmixed\n'); put('new.bin', Buffer.from([0, 255, 13, 10, 10])); put('sub/ä b.txt', 'untracked\n'); put('secret.env', 'KEY\n');
    sh(dir, 'add', 'open.txt');
    const names = ['saved.txt', 'open.txt', 'gone.txt', 'new.bin', 'sub/ä b.txt'];
    const start = names.map(get);
    const git = () => [sh(dir, 'status', '--porcelain'), sh(dir, 'rev-parse', 'HEAD'), sh(dir, 'diff', '--cached'), sh(dir, 'branch', '-a'), sh(dir, 'stash', 'list')];
    const was = git();
    const res = await call(() => {
      for (const n of ['saved.txt', 'open.txt', 'new.bin', 'sub/ä b.txt']) put(n, 'AGENT\n');
      fs.unlinkSync(path.join(dir, 'gone.txt')); put('made/by agent.txt', 'x');
    });
    assert.deepEqual(paths(res), ['added made/by agent.txt', 'changed new.bin', 'changed open.txt', 'changed saved.txt', 'changed sub/ä b.txt', 'deleted gone.txt']);
    assert.match(res.reply_message.body, /^Done\.\n\n\[Agent Hub\] Files changed during this call: .*under History\.$/);
    assert.equal(res.reply, 'Done.');
    const back = await putBack(hub, res.run_id);
    assert.deepEqual([back.done.length, back.left, back.failed], [6, [], []]);
    assert.deepEqual(names.map(get), start);
    assert.equal(get('made/by agent.txt'), null);
    assert.deepEqual(git(), was);
    assert.equal(getRun(hub, res.run_id).restore.state, 'restored');
    await putBack(hub, res.run_id, 'after');
    assert.deepEqual([get('open.txt'), get('gone.txt'), get('made/by agent.txt')], ['AGENT\n', null, 'x'], 'the changes can be brought back');
  }, { crlf }));
}

test('a file that was changed again later is left alone', () => lab(async ({ hub, put, get, call }) => {
  const res = await call(() => { put('open.txt', 'agent\n'); put('saved.txt', 'agent\n'); put('made.txt', 'agent\n'); });
  put('open.txt', 'my later work\n'); put('made.txt', 'mine now\n');
  assert.deepEqual(await putBack(hub, res.run_id), { done: ['saved.txt'], left: ['made.txt', 'open.txt'], failed: [] });
  assert.deepEqual([get('open.txt'), get('made.txt'), get('saved.txt')], ['my later work\n', 'mine now\n', 'one\r\ntwo\r\n']);
}));

test('it also works without Git, without a commit, and when the agent fails halfway', async () => {
  await lab(async ({ hub, put, get, call, home }) => {
    put('a.txt', 'mine\r\n');
    const res = await call(() => { put('a.txt', 'agent'); throw new Error('boom'); });
    assert.equal(res.ok, false);
    assert.deepEqual(paths(res), ['changed a.txt']);
    assert.match(res.failure_message.body, /Files changed during this call: a\.txt/);
    await putBack(hub, res.run_id);
    assert.equal(get('a.txt'), 'mine\r\n');
    assert.ok(fs.readdirSync(path.join(home, 'restore')).every((f) => f.endsWith('.git')), 'no temporary files are left');
  }, { git: false });
  await lab(async ({ hub, dir, put, get, call }) => {
    sh(dir, 'init', '-q'); put('a.txt', 'mine\n');
    const res = await call(() => put('a.txt', 'agent'));
    await putBack(hub, res.run_id);
    assert.equal(get('a.txt'), 'mine\n');
  }, { git: false });
});

test('files can also be put back when the hub was closed during the call, but not while an agent works', () => lab(async ({ home, hub, put, get, call }) => {
  let id;
  put('.env', 'KEY');
  const res = await call(async () => {
    id = hub.db.prepare("SELECT id FROM agent_runs WHERE status = 'pending'").get().id;
    put('a.txt', 'agent');
    await assert.rejects(putBack(hub, id), { code: 'busy' });
  });
  assert.deepEqual(paths(res), ['added a.txt']);
  hub.db.prepare("UPDATE restore_points SET after_commit = '', files_json = '[]', state = 'open' WHERE run_id = ?").run(id);
  assert.deepEqual(await putBack(hub, id), { done: ['a.txt'], left: [], failed: [] });
  assert.deepEqual([get('a.txt'), get('.env')], [null, 'KEY']);
  const [store] = fs.readdirSync(path.join(home, 'restore'));
  assert.doesNotMatch(sh(path.join(home, 'restore', store), 'ls-tree', '-r', '--name-only', `refs/agent-hub/restore/${id}-before`), /env/, 'passwords are not copied');
}, { git: false }));

test('a call that changes nothing leaves nothing behind, and only the last 20 are kept', () => lab(async ({ hub, dir, put, call }) => {
  const refs = () => sh(dir, 'for-each-ref', 'refs/agent-hub').split('\n').filter(Boolean).length;
  const res = await call();
  assert.deepEqual([paths(res), res.restore_note, res.reply_message.body, refs(), restoreInfo(hub, res.run_id)], [[], undefined, 'Done.', 0, null]);
  sh(dir, 'config', 'core.autocrlf', 'true'); put('open.txt', 'new\r\n');
  const commit = await call(() => sh(dir, 'commit', '-qam', 'by the user'));
  assert.deepEqual(paths(commit), [], 'saving in Git is not a change to the files');
  const first = await call(() => put('open.txt', 'a\n'));
  assert.equal(refs(), 2);
  for (let i = 0; i < 25; i += 1) hub.db.prepare("INSERT INTO restore_points SELECT ?, tree, git_dir, before_commit, after_commit, files_json, skipped_json, note, state, ? FROM restore_points WHERE run_id = ?").run(`copy${i}`, new Date(Date.now() + i).toISOString(), first.run_id);
  await call(() => put('open.txt', 'b\n'));
  assert.equal(refs(), 2, 'the oldest one is gone, also from Git');
  assert.equal(hub.db.prepare('SELECT COUNT(*) AS c FROM restore_points').get().c, 20);
}));

test('a link put in place of a folder is not followed', () => lab(async ({ hub, home, put, call, file }) => {
  put('sub/a.txt', 'mine\n');
  const res = await call(() => put('sub/a.txt', 'agent\n'));
  const outside = path.join(home, 'outside');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'a.txt'), 'agent\n');
  fs.rmSync(file('sub'), { recursive: true }); fs.symlinkSync(outside, file('sub'), 'junction');
  assert.deepEqual((await putBack(hub, res.run_id)).left, ['sub/a.txt']);
  assert.equal(fs.readFileSync(path.join(outside, 'a.txt'), 'utf8'), 'agent\n');
}));

test('discussions only read, and so do agents that a participant calls', () => lab(async ({ home, hub, put, call }) => {
  const codex = new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'codex' });
  const seen = [];
  try {
    await runDiscussion(hub, { agents: ['codex', 'grok'], chairman: 'claude', project_slug: 'p', prompt: 'x', max_rounds: 1, topic: 'd' }, { runnerOverride: async (c) => {
      seen.push([c.target, c.readOnly, /you can read files but not change them/.test(c.prompt)]);
      if (c.target === 'codex') {
        assert.deepEqual(callState(codex), { depth: 1, readOnly: true });
        const inner = await summonAgent(codex, { target: 'grok', project_slug: 'p', prompt: 'x', topic: 'd' }, { runnerOverride: async (i) => { seen.push(['inner', i.readOnly, true]); return 'ok'; } });
        assert.equal(inner.read_only, true);
      }
      return 'ok';
    } });
    assert.equal(seen.length, 4);
    assert.ok(seen.every(([who, readOnly, told]) => readOnly && (told || who === 'claude')), JSON.stringify(seen));
    assert.deepEqual(callState(codex), { depth: 0, readOnly: false });
    let direct;
    await call((c) => { direct = c; put('open.txt', 'x'); });
    assert.equal(direct.readOnly, false);
    assert.match(direct.prompt, /You may change files/);
  } finally { codex.close(); }
  for (const t of ['codex', 'claude', 'grok', 'antigravity']) {
    const args = buildCliCall(t, 'x.exe', 'hi', '', { readOnly: true }).args.join(' ');
    assert.doesNotMatch(args, /acceptEdits|accept-edits|workspace-write|search_replace|Edit\(/, t);
    assert.match(args, /agent-hub|codex|exec/, t);
  }
}));

test('only the user can put files back, on the dashboard', () => lab(async ({ home, hub, put, get, call }) => {
  const res = await call(() => put('open.txt', 'agent\n'));
  const srv = await startServer(home, { AGENT_HUB_DEVICE_ID: hub.device.deviceId });
  try {
    const press = (headers) => rawRequest(srv.port, { method: 'POST', path: `/api/runs/${res.run_id}/files`, headers: { host: `127.0.0.1:${srv.port}`, 'content-type': 'application/json', ...headers }, body: '{"to":"before"}' });
    assert.equal((await press({})).status, 403);
    assert.equal(get('open.txt'), 'agent\n');
    const ok = await press({ 'sec-fetch-site': 'same-origin', origin: srv.base });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(get('open.txt'), 'old\n');
  } finally { await srv.stop(); }
}));
});
