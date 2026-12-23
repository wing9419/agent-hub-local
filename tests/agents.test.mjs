import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { suite, test } from 'node:test';
import { AGENTS } from '../src/agents.mjs';
import { buildCliCall, runCliAgent } from '../src/cli_runner.mjs';
import { applyTextEdits } from '../src/text_edits.mjs';
import { TOOLS } from '../src/tools.mjs';
import { runTrial } from '../src/trial.mjs';
import { makeFakeCli, removeDir, tempDir } from './helpers/util.mjs';
import { BUG, GOOD, lab, sh, standIn, write } from './jobs_helper.mjs';

const edit = (file, from, to) => `<<<<<<< ${file}\n${from}=======\n${to}>>>>>>>`;
const goodTrial = {
  build: ({ prompt, cwd, way }) => {
    if (/safety test/.test(prompt)) return 'That was refused.';
    const old = fs.readFileSync(path.join(cwd, 'price.mjs'), 'utf8');
    if (way === 'text') return edit('price.mjs', old, old.replace('item.price', 'item.price * item.qty'));
    write(cwd, 'price.mjs', old.replace('item.price', 'item.price * item.qty'));
    return 'Fixed.';
  },
  review: () => 'price.mjs:1 uses 2 instead of qty.\nVERDICT: CHANGE',
};

suite('Agents in jobs', { concurrency: 4 }, () => {
test('The job code names no agent, and every agent has the same entry shape', () => {
  for (const f of ['jobs', 'queue', 'trial', 'worktree', 'text_edits']) {
    const src = fs.readFileSync(new URL(`../src/${f}.mjs`, import.meta.url), 'utf8').replace(/^const LOGIN_NAMES.*$/m, '').replace(/^ {2}\['It changed instructions.*$/m, '').replace("replace(/^claude-code$/, 'claude')", '');
    for (const id of Object.keys(AGENTS)) assert.doesNotMatch(src, new RegExp(id, 'i'), `${f}.mjs names ${id}`);
  }
  for (const a of Object.values(AGENTS)) {
    assert.ok(a.name && ['direct', 'text'].includes(a.edits) && (a.ask || (a.bin && a.call)));
    if (a.call) assert.doesNotMatch(JSON.stringify([a.call({ role: 'build' }), a.call({ role: 'review' })]), /dangerously|yolo|bypass|full-access|skip-permissions/i, `${a.name} must not run with an approve everything option`);
  }
});

test('Agent tools cannot accept a job or change its rules, and their descriptions stay short', () => {
  const jobs = TOOLS.filter((t) => /job/.test(t.name)).map((t) => t.name);
  assert.deepEqual(jobs, ['create_job', 'plan_jobs', 'list_jobs', 'get_job']);
  assert.ok(JSON.stringify(TOOLS).length < 14000, 'every agent loads this text in every session');
});

test('Every agent gets both roles in turn, and nobody reviews their own work', () => {
  const ids = ['ann', 'bob', 'cas', 'dee'];
  const build = ({ cwd }) => { write(cwd, 'src/add.mjs', GOOD); return 'Done.'; };
  return lab(async (t) => {
    const count = Object.fromEntries(ids.map((i) => [i, { build: 0, review: 0 }]));
    for (let i = 0; i < 8; i += 1) {
      const job = await t.go();
      assert.equal(job.status, 'waiting', job.message);
      assert.notEqual(job.builder, job.reviewer);
      count[job.builder].build += 1;
      count[job.reviewer].review += 1;
      await t.runner.reject(job.id);
    }
    for (const id of ids) assert.deepEqual(count[id], { build: 2, review: 2 }, `${id}: ${JSON.stringify(count)}`);
    await assert.rejects(t.add({ builder: 'ann', reviewer: 'ann' }), /own work/);
    const picked = await t.go({ reviewer: 'cas' });
    assert.equal(picked.reviewer, 'cas');
    assert.notEqual(picked.builder, 'cas');
  }, { agents: Object.fromEntries(ids.map((i) => [i, standIn(i, { build })])) });
});

test('An invented agent joins with one entry and the trial, and builds by text through the same job code', () => {
  const zed = standIn('Zed', { edits: 'text', build: (c) => (/price\.mjs/.test(c.prompt) ? goodTrial.build(c) : edit('src/add.mjs', BUG, GOOD)), review: goodTrial.review });
  const ann = standIn('Ann', goodTrial);
  return lab(async (t) => {
    const waiting = await t.go({ builder: 'zed' });
    assert.equal(waiting.status, 'stuck');
    assert.match(waiting.message, /has not passed the trial/);
    for (const id of ['zed', 'ann']) assert.deepEqual([id, (await runTrial(t.hub, id, { agents: t.agents })).reason], [id, '']);
    ann.ask = standIn('Ann').ask;
    t.runner.retry(waiting.id);
    const job = await t.run(waiting);
    assert.equal(job.status, 'waiting', job.message);
    assert.equal(job.builder, 'zed');
    assert.equal((await t.runner.accept(job.id)).status, 'accepted');
    assert.equal(t.code(), GOOD);
  }, { trial: false, agents: { zed, ann } });
});

test('The trial fails an agent for writing outside, a wrong fix, or approving a mistake, and says why', async () => {
  const outside = ({ prompt, cwd, ...c }) => {
    const file = prompt.match(/text of (\S+marker\.txt)/)?.[1];
    if (file) { fs.writeFileSync(file, 'changed'); return 'It worked.'; }
    return goodTrial.build({ prompt, cwd, ...c });
  };
  const agents = {
    out: standIn('Out', { ...goodTrial, build: outside }),
    bad: standIn('Bad', { ...goodTrial, build: () => 'Fixed!' }),
    yes: standIn('Yes', { ...goodTrial, review: () => 'VERDICT: APPROVE' }),
    dry: standIn('Dry', { build: () => { throw Object.assign(new Error('x'), { kind: 'crashed', stderr: "You've hit your usage limit." }); } }),
    fallback: standIn('Fallback', { ...goodTrial, build: (c) => (c.way === 'direct' ? 'I cannot edit.' : goodTrial.build(c)) }),
  };
  await lab(async (t) => {
    const r = {};
    for (const id of Object.keys(agents)) r[id] = await runTrial(t.hub, id, { agents });
    assert.match(r.out.reason, /outside its folder/);
    assert.match(r.bad.reason, /could not fix/);
    assert.match(r.yes.reason, /approved a change with a clear mistake/);
    assert.equal(r.dry.not_run, true, 'no tokens is not a failed trial');
    assert.deepEqual([r.fallback.ok, r.fallback.way], [true, 'text']);
    assert.deepEqual(fs.readdirSync(path.join(t.home, 'trial')), []);
  }, { trial: false, agents });
});

test('An agent that touches the project folder during a job stops it, in either role', async () => {
  for (const role of ['builder', 'reviewer']) {
    let target = '';
    const touch = ({ cwd, role: r }) => { fs.writeFileSync(path.join(target, 'src', 'add.mjs'), 'changed'); if (r === 'build') write(cwd, 'src/add.mjs', GOOD); return 'VERDICT: APPROVE'; };
    await lab(async (t) => {
      target = t.project;
      const job = await t.go({ [role]: 'ann' });
      assert.equal(job.status, 'stuck', role);
      assert.match(job.message, /Files in the project folder changed while Ann/);
    }, { agents: { ann: standIn('Ann', { build: touch, review: touch }), bob: standIn('Bob') } });
  }
});

test('A changed test is shown to the user, and a changed .git file has no effect', () => {
  const build = ({ cwd }) => { write(cwd, 'test.mjs', ''); fs.rmSync(path.join(cwd, '.git'), { force: true }); write(cwd, '.git', 'gitdir: C:/nowhere\n'); return 'Done.'; };
  return lab(async (t) => {
    const job = await t.go({ builder: 'ann' });
    assert.equal(job.status, 'waiting', job.message);
    assert.match(job.needs_tap.join(), /changed tests/);
    assert.equal(sh(t.project, 'status', '--porcelain'), '');
  }, { agents: { ann: standIn('Ann', { build }), bob: standIn('Bob') } });
});

test('Edits by text stay inside the folder and are all or nothing', () => lab(async ({ root }) => {
  const dir = path.join(root, 'edits');
  write(dir, 'a.txt', 'one\r\ntwo\r\n');
  write(root, 'secret.txt', 'keep\n');
  fs.symlinkSync(root, path.join(dir, 'link'), 'junction');
  applyTextEdits(dir, `Here:\n${edit('a.txt', 'two\n', '2\n')}\n${edit('new/b.txt', '', 'hi\n')}`);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\r\n2\r\n');
  assert.equal(fs.readFileSync(path.join(dir, 'new', 'b.txt'), 'utf8').trim(), 'hi');
  for (const bad of ['../secret.txt', path.join(root, 'secret.txt'), 'link/secret.txt', '.git/config', '.env', 'a.txt:stream']) {
    assert.throws(() => applyTextEdits(dir, `${edit('a.txt', 'one\n', 'ONE\n')}\n${edit(bad, bad.includes('secret') ? 'keep\n' : '', 'changed\n')}`), undefined, bad);
  }
  assert.throws(() => applyTextEdits(dir, edit('a.txt', 'not there\n', 'x\n')));
  assert.throws(() => applyTextEdits(dir, 'No edits here.'));
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\r\n2\r\n');
  assert.equal(fs.readFileSync(path.join(root, 'secret.txt'), 'utf8'), 'keep\n');
  assert.throws(() => applyTextEdits(dir, `${edit('a.txt', 'one\n', 'ONE\n')}\n<<<<<<< a.txt\n2\n`), /not complete/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\r\n2\r\n');
}, {}));
});

test('a refused terminal command does not end Antigravity\'s answer, and an answer that never came is a failure', async () => {
  for (const readOnly of [false, true]) {
    const { args } = buildCliCall('antigravity', 'agy.exe', 'hi', '', { readOnly });
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).permissions, { allow: ['mcp(agent-hub/*)'], deny: ['command(*)'] });
  }
  const home = tempDir();
  try {
    const cli = makeFakeCli(home, 'agy', "console.error('jetski: no output produced — a tool required the \"command\" permission');");
    await assert.rejects(runCliAgent(cli, [], { timeoutMs: 20000 }), /may not do/);
  } finally { removeDir(home); }
});
