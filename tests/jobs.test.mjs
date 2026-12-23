import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { suite, test } from 'node:test';
import { failingPart, getJob, JobRunner, readVerdict, reasonsForTap, setJobSettings } from '../src/jobs.mjs';
import { BUG, GOOD, lab, NODE, sh, standIn, TOKENS, write } from './jobs_helper.mjs';

suite('Jobs', { concurrency: 4 }, () => {
test('A job is built, tested, reviewed, accepted as one commit and undone', () => lab(async (t) => {
  write(t.project, '.git/hooks/pre-commit', '#!/bin/sh\ntouch hook-ran\nexit 1\n');
  const before = sh(t.project, 'rev-parse', 'HEAD');
  let job = await t.go();
  assert.equal(job.status, 'waiting', job.message);
  assert.equal(job.test_state, 'passed');
  assert.notEqual(job.builder, job.reviewer);
  assert.equal(job.tokens, 2 * (TOKENS.fresh + TOKENS.out));
  assert.deepEqual(job.spent.map((s) => s.role), ['build', 'review']);
  assert.equal(t.code(), BUG, 'the project must not change before the user accepts');
  assert.equal(sh(t.project, 'rev-parse', 'HEAD'), before);
  job = await t.runner.accept(job.id);
  assert.equal(job.status, 'accepted');
  assert.equal(t.code(), GOOD);
  assert.equal(sh(t.project, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(sh(t.project, 'status', '--porcelain'), '');
  assert.deepEqual(t.copies(), []);
  assert.equal(sh(t.project, 'branch', '--list', 'hub/*'), '');
  job = await t.runner.undo(job.id);
  assert.equal(job.status, 'undone');
  assert.equal(t.code(), BUG);
  assert.equal(sh(t.project, 'rev-list', '--count', 'HEAD'), '3');
  assert.ok(!fs.existsSync(path.join(t.project, 'hook-ran')), 'the project hooks must not run');
}));

test('A failed test goes back to the same builder in its own session, with only the failing part', () => {
  const ann = standIn('Ann', { build: ({ cwd }, n) => { write(cwd, 'src/add.mjs', n === 1 ? 'export const add = (a, b) => a * b;\n' : GOOD); return 'Done.'; } });
  return lab(async (t) => {
    const job = await t.go({ builder: 'ann' });
    assert.equal(job.status, 'waiting', job.message);
    assert.equal(job.builds, 2);
    const [first, second] = ann.seen;
    assert.equal(first.session, '');
    assert.equal(second.session, 'Ann-1');
    assert.match(second.prompt, /expected 5, actual 6/);
    assert.doesNotMatch(second.prompt, /You are building one change|add\(\) must add/, 'rules and request are not sent twice');
    assert.equal(t.agents.bob.seen.length, 1, 'no review before the tests pass');
  }, { agents: { ann, bob: standIn('Bob') } });
});

test('Asked changes go back to the builder, and the second review only gets what changed', () => {
  const ann = standIn('Ann', { build: ({ cwd }, n) => { write(cwd, 'src/add.mjs', n === 1 ? `// old note\n${GOOD}` : GOOD); return 'Done.'; } });
  const bob = standIn('Bob', { review: (_c, n) => (n === 1 ? 'src/add.mjs:1 remove the note.\nVERDICT: CHANGE' : 'VERDICT: APPROVE') });
  return lab(async (t) => {
    const job = await t.go({ builder: 'ann', reviewer: 'bob' });
    assert.equal(job.status, 'waiting', job.message);
    assert.match(ann.seen[1].prompt, /remove the note/);
    assert.equal(bob.seen[1].session, 'Bob-1');
    assert.match(bob.seen[1].prompt, /-\/\/ old note/);
    assert.doesNotMatch(bob.seen[1].prompt, /a - b|You are reviewing/);
  }, { agents: { ann, bob } });
});

test('It stops after 3 builds, and earlier if the same test fails the same way twice', async () => {
  const review = () => 'Not good.\nVERDICT: CHANGE';
  const build = ({ cwd }, n) => { write(cwd, 'src/add.mjs', `${GOOD}// ${n}\n`); return 'Done.'; };
  await lab(async (t) => {
    const job = await t.go();
    assert.equal(job.status, 'stuck');
    assert.match(job.message, /after 3 tries/);
    assert.equal(job.builds, 3);
    assert.equal(t.runner.retry(job.id).status, 'building');
    assert.equal((await t.runner.reject((await t.run(job)).id)).status, 'rejected');
    assert.equal(t.code(), BUG);
    assert.deepEqual(t.copies(), []);
  }, { agents: { ann: standIn('Ann', { build, review }), bob: standIn('Bob', { build, review }) } });
  const wrong = ({ cwd }, n) => { write(cwd, 'src/add.mjs', `export const add = (a, b) => a * b; // ${n}\n`); return 'All tests pass now!'; };
  await lab(async (t) => {
    const job = await t.go();
    assert.equal(job.status, 'stuck');
    assert.match(job.message, /same way twice/);
    assert.equal(job.builds, 2);
  }, { agents: { ann: standIn('Ann', { build: wrong }), bob: standIn('Bob', { build: wrong }) } });
});

test('An unreadable review, or a reviewer that edits files, never counts as approval', async () => {
  for (const [review, why, calls] of [[() => 'I approve, looks great!', /no clear verdict/, 2], [({ cwd }) => { write(cwd, 'src/add.mjs', 'x'); return 'VERDICT: APPROVE'; }, /reviewer changed files/, 1]]) {
    const bob = standIn('Bob', { review });
    await lab(async (t) => {
      const job = await t.go({ reviewer: 'bob' });
      assert.equal(job.status, 'stuck');
      assert.match(job.message, why);
      assert.equal(bob.seen.length, calls);
      await assert.rejects(t.runner.accept(job.id), /not possible/);
    }, { agents: { ann: standIn('Ann'), bob } });
  }
  assert.equal(readVerdict('ok\n**VERDICT: APPROVE**\n'), 'approve');
  assert.equal(readVerdict('VERDICT: APPROVE\nbut fix this first'), '');
  assert.equal(readVerdict('VERDICT: APPROVE or VERDICT: CHANGE'), '');
});

test('Stop ends a job at once, and a job that was cut off carries on where it was', async () => {
  let started;
  const begun = new Promise((r) => { started = r; });
  const slow = ({ signal, cwd }, n) => (n > 1 ? (write(cwd, 'src/add.mjs', GOOD), 'Done.') : new Promise((_r, no) => { started(); write(cwd, 'half.txt', 'half'); signal.addEventListener('abort', () => no(Object.assign(new Error('stopped'), { kind: 'cancelled' }))); }));
  await lab(async (t) => {
    const job = await t.add({ builder: 'ann' });
    t.runner.tick();
    await begun;
    assert.equal((await t.runner.stop(job.id)).status, 'stopped');
    assert.equal(t.code(), BUG);
    assert.deepEqual(t.copies(), []);
  }, { agents: { ann: standIn('Ann', { build: slow }), bob: standIn('Bob') } });
  const again = new Promise((r) => { started = r; });
  await lab(async (t) => {
    const job = await t.add({ builder: 'ann' });
    t.runner.tick();
    await again;
    await t.runner.close();
    assert.equal(getJob(t.hub, job.id).status, 'building');
    t.runner = new JobRunner(t.hub, { agents: t.agents });
    const done = await t.run(job);
    assert.equal(done.status, 'waiting', done.message);
    assert.deepEqual(done.changed.files, [{ status: 'M', path: 'src/add.mjs' }], 'the half finished file is gone');
  }, { agents: { ann: standIn('Ann', { build: slow }), bob: standIn('Bob') } });
});

test('Out of tokens, call limit and token limit stop the job with a clear reason', async () => {
  const empty = () => { throw Object.assign(new Error('x'), { kind: 'crashed', stderr: "You've hit your usage limit. Try again later." }); };
  await lab(async (t) => {
    const job = await t.go({ builder: 'ann' });
    assert.equal(job.status, 'building', 'it waits for new tokens');
    assert.match(job.message, /out of tokens.*Trying again/);
  }, { agents: { ann: standIn('Ann', { build: empty }), bob: standIn('Bob') } });
  await lab(async (t) => assert.match((await t.go()).message, /token limit/), { limits: { max_tokens_per_job: 10000 }, agents: { ann: standIn('Ann', { build: ({ cwd }) => { write(cwd, 'src/add.mjs', GOOD); return { text: '', tokens: { fresh: 20000, cached: 0, out: 0 } }; } }), bob: standIn('Bob', { build: ({ cwd }) => { write(cwd, 'src/add.mjs', GOOD); return { text: '', tokens: { fresh: 20000, cached: 0, out: 0 } }; } }) } });
  const lazy = () => 'Done, everything works.';
  await lab(async (t) => assert.match((await t.go()).message, /used its 2 agent calls/), { limits: { max_calls_per_job: 2 }, agents: { ann: standIn('Ann', { build: lazy }), bob: standIn('Bob', { build: lazy }) } });
});

test('Accept refuses unsaved changes, and tests and reviews again if the project moved on', () => lab(async (t) => {
  const job = await t.go();
  write(t.project, 'notes.txt', 'mine');
  await assert.rejects(t.runner.accept(job.id), /not saved in Git: notes\.txt/);
  assert.equal(fs.readFileSync(path.join(t.project, 'notes.txt'), 'utf8'), 'mine');
  sh(t.project, 'add', '-A');
  sh(t.project, 'commit', '-q', '-m', 'notes');
  assert.equal((await t.runner.accept(job.id)).status, 'testing');
  assert.equal(t.code(), BUG);
  const again = await t.run(job);
  assert.equal(again.status, 'waiting', again.message);
  assert.equal(again.spent.filter((s) => s.role === 'review').length, 2);
  assert.equal((await t.runner.accept(job.id)).status, 'accepted');
  assert.equal(t.code(), GOOD);
  assert.ok(fs.existsSync(path.join(t.project, 'notes.txt')));

  const clash = await t.go({ title: 'Clash', builder: 'ann' }).catch((e) => e);
  assert.equal(clash.status, 'stuck', 'nothing left to change is not a success');
  sh(t.project, 'checkout', '-q', '-b', 'other');
  await assert.rejects(t.runner.undo(job.id), /branch other/);
}));

test('Changes to the same lines cannot be accepted', () => lab(async (t) => {
  const job = await t.go();
  write(t.project, 'src/add.mjs', 'export const add = (a, b) => Number(a) - b;\n');
  sh(t.project, 'commit', '-qam', 'mine');
  await assert.rejects(t.runner.accept(job.id), /same lines/);
  assert.match(t.code(), /Number/);
}));

test('Automatic accept is off by default, works for small tested jobs, and every rule blocks it', () => lab(async (t) => {
  setJobSettings(t.hub, { project: 'demo', auto_accept: true });
  const job = await t.go();
  assert.equal(job.status, 'accepted', job.message);
  assert.equal(t.code(), GOOD);
  setJobSettings(t.hub, { project: 'demo', test_command: '' });
  t.agents.ann.ask = t.agents.bob.ask = async ({ role, cwd }) => { if (role === 'build') write(cwd, 'src/add.mjs', `${GOOD}// more\n`); return { text: 'VERDICT: APPROVE', tokens: null }; };
  const untested = await t.go();
  assert.equal(untested.status, 'waiting');
  assert.equal(untested.tokens_unknown, true);
  assert.match(untested.needs_tap.join(), /Not tested/);
  const why = (p, status = 'M', lines = 5) => reasonsForTap({ files: [{ status, path: p }], lines }, 'passed');
  assert.deepEqual(why('src/app.js'), []);
  for (const p of ['tests/a.mjs', 'src/a.test.js', 'test_a.py', 'package.json', 'web/package-lock.json', 'requirements.txt', 'build.sh', '.github/workflows/ci.yml', 'vite.config.js', 'CLAUDE.md', '.claude/settings.json', '.gitattributes', '.env']) assert.equal(why(p).length > 0, true, p);
  assert.match(why('src/app.js', 'D').join(), /deleted/);
  assert.match(why('src/app.js', 'M', 401).join(), /large/);
  assert.match(reasonsForTap({ files: Array.from({ length: 16 }, (_, i) => ({ status: 'A', path: `a${i}` })), lines: 16 }, 'passed').join(), /large/);
  assert.match(reasonsForTap({ files: [], lines: 0 }, 'failed').join(), /did not pass/);
}));

test('Tests get no hub or login variables, and long output is cut to the failing part', () => lab(async (t) => {
  process.env.AGENT_HUB_SAMPLE = 'hub-value';
  process.env.SAMPLE_API_KEY = 'login-value';
  try {
    setJobSettings(t.hub, { project: 'demo', test_command: `${NODE} -e "console.error('error: ' + Object.values(process.env).filter((v) => ['hub-value', 'login-value'].includes(v)).length + ' leaked'); process.exit(1)"` });
    const job = await t.go();
    assert.match(job.events.find((e) => e.kind === 'test').text, /error: 0 leaked/);
  } finally { delete process.env.AGENT_HUB_SAMPLE; delete process.env.SAMPLE_API_KEY; }
  const cut = failingPart(`${'ok fine\n'.repeat(5000)}not ok 7 - adds\n  expected 5\n${'ok fine\n'.repeat(5000)}${'error: same\n'.repeat(900)}`);
  assert.match(cut, /not ok 7 - adds/);
  assert.ok(cut.length < 200, 'repeats are sent once');
}));
});
