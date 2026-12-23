import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { suite, test } from 'node:test';
import { createJob, decidePlan, getJob, JobRunner, planJobs, setJobSettings } from '../src/jobs.mjs';
import { getOptions, holdReason, setOptions, summary } from '../src/queue.mjs';
import { GOOD, lab, sh, standIn, write } from './jobs_helper.mjs';

// Each job adds the file named in its request, unless the request says it should fail.
const build = ({ prompt, cwd }) => {
  const [, name] = prompt.match(/Add (\w+)/) || [];
  if (/break the tests/.test(prompt)) { write(cwd, 'src/add.mjs', 'broken('); return 'Done.'; }
  if (name) write(cwd, `${name}.txt`, name);
  return 'Done.';
};
const crew = (over = {}) => Object.fromEntries(['ann', 'bob', 'cas'].map((i) => [i, standIn(i, { build, ...over })]));
const good = (t) => { write(t.project, 'src/add.mjs', GOOD); sh(t.project, 'commit', '-qam', 'good'); };
const idle = async (t, max = 60) => { // Runs until nothing more can start.
  for (let i = 0; i < max; i += 1) {
    t.runner.tick();
    if (!t.runner.running.size) return;
    await Promise.race([...t.runner.running.values()].map((r) => r.promise));
  }
};
const status = (t, j) => getJob(t.hub, j.id).status;

suite('Job queue', { concurrency: 4 }, () => {
test('A plan of linked jobs starts with one press; one that fails holds up what depends on it, and the summary says so', () => lab(async (t) => {
  good(t);
  const { plan_id: plan, jobs } = await planJobs(t.hub, { project_slug: 'demo', agent: 'ann', jobs: [
    { title: 'One', request: 'Add one' }, { title: 'Two', request: 'Add two', after: 1 }, { title: 'Bad', request: 'break the tests', after: 1 }, { title: 'After bad', request: 'Add never', after: 3 },
  ] }, { agents: t.agents });
  await idle(t);
  assert.equal(status(t, jobs[0]), 'draft', 'nothing starts before the user presses Start');
  decidePlan(t.hub, plan, true);
  assert.throws(() => decidePlan(t.hub, plan, true), /already started/);
  await idle(t);
  assert.deepEqual(jobs.map((j) => status(t, j)), ['waiting', 'waiting', 'stuck', 'queued']);
  assert.deepEqual(getJob(t.hub, jobs[1].id).changed.files, [{ status: 'A', path: 'two.txt' }], 'only its own change is shown');
  const s = summary(t.hub);
  assert.deepEqual([s.waiting.map((j) => j.title), s.stuck.map((j) => j.title), s.left], [['One', 'Two'], ['Bad'], 1]);
  assert.match(s.stuck[0].why, /after 3 tries/);
  await assert.rejects(t.runner.accept(jobs[1].id), /Accept that one first/);
  await t.runner.accept(jobs[0].id);
  const two = await t.runner.accept(jobs[1].id);
  assert.equal(two.status, 'accepted', 'the same files as reviewed, so no second review');
  assert.equal(two.spent.length, 2);
  assert.ok(fs.existsSync(path.join(t.project, 'one.txt')) && fs.existsSync(path.join(t.project, 'two.txt')));
  await t.runner.reject(jobs[2].id);
  assert.equal(status(t, jobs[3]), 'stopped');
  assert.match(getJob(t.hub, jobs[3].id).message, /"Bad" was rejected/);
  assert.deepEqual(t.copies(), []);
}, { agents: crew() }));

test('A plan is made completely or not at all', () => lab(async (t) => {
  const plan = (jobs) => planJobs(t.hub, { project_slug: 'demo', jobs }, { agents: t.agents });
  await assert.rejects(plan([{ title: 'a', request: 'a' }, { title: 'b', request: 'b', after: 2 }]), /earlier job/);
  await assert.rejects(plan([{ title: 'a', request: 'a' }, { title: 'b', request: '' }]), /Say what/);
  await assert.rejects(plan([]), /1 to 20/);
  assert.equal(t.hub.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
}));

test('Jobs in one project take turns, and up to 3 in different projects run at once with different builders', () => {
  let now = 0;
  let most = 0;
  const slow = async (c) => { now += 1; most = Math.max(most, now); await new Promise((r) => setTimeout(r, 1500)); now -= 1; return build(c); };
  return lab(async (t) => {
    good(t);
    setOptions(t.hub, { parallel: 9 });
    assert.equal(getOptions(t.hub).parallel, 3);
    for (const n of ['one', 'two']) await t.add({ request: `Add ${n}` });
    await idle(t);
    assert.equal(most, 1);
    for (const p of ['p2', 'p3']) { sh(t.root, 'clone', '-q', t.project, p); t.hub.upsertProject({ slug: p, name: p, local_path: path.join(t.root, p) }); }
    const jobs = [];
    for (const p of ['demo', 'p2', 'p3']) jobs.push(await t.add({ project_slug: p, request: 'Add three' }));
    await idle(t);
    assert.equal(most, 3);
    assert.equal(new Set(jobs.map((j) => getJob(t.hub, j.id).builder)).size, 3);
    most = 0;
    setJobSettings(t.hub, { project: 'demo', same_time: true });
    for (const n of ['four', 'five']) await t.add({ request: `Add ${n}` });
    await idle(t);
    assert.equal(most, 2);
  }, { agents: crew({ build: slow }) });
});

test('Out of tokens: the job waits and tries again, or passes to another agent if the user allowed that', async () => {
  let empty = true;
  const agents = crew();
  agents.ann = standIn('ann', { build: (c) => { if (empty) throw Object.assign(new Error('x'), { kind: 'crashed', stderr: "You've hit your usage limit." }); return build(c); } });
  await lab(async (t) => {
    good(t);
    t.runner = new JobRunner(t.hub, { agents, waitMs: 400 });
    const waits = await t.add({ request: 'Add one', builder: 'ann' });
    await t.run(waits);
    assert.equal(status(t, waits), 'building');
    assert.match(getJob(t.hub, waits.id).message, /out of tokens.*Trying again at \d\d:\d\d/);
    t.runner.tick();
    assert.equal(t.runner.running.size, 0, 'it does not try again too soon');
    empty = false;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await t.run(waits)).status, 'waiting');
    assert.equal(getJob(t.hub, waits.id).builder, 'ann');
    empty = true;
    const passes = await t.go({ request: 'Add two', builder: 'ann', reviewer: 'bob', pass_on: true });
    assert.equal(passes.status, 'waiting', passes.message);
    assert.equal(passes.builder, 'cas', 'not the reviewer');
  }, { agents });
});

test('New jobs wait for their time, and stop at 2 stuck jobs in a row, the token limit, the daily limit or a full disk', () => lab(async (t) => {
  const later = await t.add({ start_at: new Date(Date.now() + 60000).toISOString() });
  await idle(t);
  assert.equal(status(t, later), 'queued');
  await assert.rejects(t.add({ start_at: 'soon' }), /not a date/);
  await t.runner.stop(later.id);
  for (let i = 0; i < 2; i += 1) assert.equal((await t.go({ request: 'break the tests' })).status, 'stuck');
  assert.match(holdReason(t.hub), /Two jobs in a row/);
  assert.equal((await t.go({ request: 'Add one' })).status, 'queued');
  setOptions(t.hub, { paused: '' });
  assert.equal(holdReason(t.hub), '');
  assert.match(holdReason(t.hub, () => 2.9e9), /3 GB/);
  setOptions(t.hub, { night_tokens: 10000 });
  assert.equal(holdReason(t.hub), '');
  t.hub.db.prepare("INSERT INTO job_events (job_id, at, kind, tokens_json) VALUES ('x', ?, 'build', ?)").run(new Date().toISOString(), JSON.stringify({ fresh: 9000, cached: 5e6, out: 1000 }));
  assert.match(holdReason(t.hub), /10,000 tokens in 12 hours/);
  setOptions(t.hub, { night_tokens: 1e6 });
  fs.writeFileSync(path.join(t.home, 'settings.json'), '{"daily_call_cap": 1}');
  assert.match(holdReason(t.hub), /Today's limit/);
}, { agents: crew() }));

test('Work built on a job is stopped when that job is rejected or undone, also while it runs', () => {
  let begun;
  const started = new Promise((r) => { begun = r; });
  const slow = (c) => (/Add two/.test(c.prompt) ? new Promise((_r, no) => { begun(); c.signal.addEventListener('abort', () => no(Object.assign(new Error('stopped'), { kind: 'cancelled' }))); }) : build(c));
  return lab(async (t) => {
    good(t);
    const one = await t.go({ request: 'Add one' });
    const two = await t.add({ request: 'Add two', after_job: one.id });
    const three = await t.add({ request: 'Add three', after_job: two.id });
    t.runner.tick();
    await started;
    await t.runner.reject(one.id);
    assert.deepEqual([one, two, three].map((j) => status(t, j)), ['rejected', 'stopped', 'stopped']);
    assert.deepEqual(t.copies(), []);
    await assert.rejects(createJob(t.hub, { project_slug: 'demo', request: 'x', after_job: 'job_none' }, { agents: t.agents }), /same project/);
  }, { agents: crew({ build: slow }) });
});

test('Automatic accept also takes the linked jobs, in order', () => lab(async (t) => {
  good(t);
  setJobSettings(t.hub, { project: 'demo', auto_accept: true });
  const one = await t.add({ request: 'Add one' });
  const two = await t.add({ request: 'Add two', after_job: one.id });
  await idle(t);
  assert.deepEqual([one, two].map((j) => status(t, j)), ['accepted', 'accepted']);
}, { agents: crew() }));
});
