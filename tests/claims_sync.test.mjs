import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { claimTask, saveSyncConfig, syncBoth, syncPull, syncPush } from '../src/sync.mjs';
import { removeDir, startServer, tempDir, waitFor } from './helpers/util.mjs';

const git = (...args) => execFileSync('git', args, { windowsHide: true, encoding: 'utf8' }).trim();
const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
const code = (c) => (e) => e.code === c;

function openAs(home, device, agent) {
  process.env.AGENT_HUB_DEVICE_ID = device;
  try { return new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: agent }); } finally { delete process.env.AGENT_HUB_DEVICE_ID; }
}

async function withDevices(names, fn) {
  const work = tempDir();
  const bare = path.join(work, 'remote.git');
  git('init', '--bare', '--initial-branch=main', bare);
  const hubs = names.map((n) => {
    const home = path.join(work, n);
    saveSyncConfig({ enabled: true, repoUrl: bare, branch: 'main', localRepoDir: path.join(home, 'sync-repo') }, home);
    return openAs(home, `dev-${n}`, `agent-${n}`);
  });
  const commits = () => Number(git('-C', bare, 'rev-list', '--count', 'main'));
  try { await fn(...hubs, { work, bare, commits }); } finally { hubs.forEach((x) => x.close()); removeDir(work); }
}

const setRemote = (hub, repoUrl) => {
  git('-C', path.join(hub.homeDir, 'sync-repo'), 'remote', 'set-url', 'origin', repoUrl);
};

describe('claims and sync', { concurrency: 8 }, () => {
  for (const aSendsFirst of [false, true]) {
    test(`one offline edit is kept when another device sent several (${aSendsFirst ? 'after' : 'before'} it was sent)`, () => withDevices(['a', 'b'], async (a, b) => {
      const t = a.createTask({ title: 'Shared', status: 'todo' }).task;
      ok(await syncPush(a));
      ok(await syncPull(b));
      a.updateTask({ task_id: t.id, next_action: 'A_ONLY_EDIT' });
      if (aSendsFirst) {
        for (const n of ['B1', 'B2', 'B3']) b.updateTask({ task_id: t.id, next_action: n });
        ok(await syncPush(a));
        ok(await syncPush(b));
      } else {
        // Each of these is sent on its own, so B's version number is far ahead of an edit it never saw.
        for (const n of ['B1', 'B2', 'B3']) { b.updateTask({ task_id: t.id, next_action: n }); ok(await syncPush(b)); }
      }
      ok(await syncBoth(a));
      assert.equal(a.listTasks()[0].next_action, 'B3');
      assert.deepEqual(a.listConflicts().map((c) => c.losing.next_action), ['A_ONLY_EDIT']);

      // Later edits build on what both have seen, so nothing new is reported.
      a.updateTask({ task_id: t.id, next_action: 'A after B3' });
      ok(await syncPush(a));
      ok(await syncBoth(b));
      b.updateTask({ task_id: t.id, next_action: 'B after A' });
      ok(await syncPush(b));
      ok(await syncBoth(a));
      assert.equal(a.listTasks()[0].next_action, 'B after A');
      assert.equal(a.listConflicts().length, 1);
    }));
  }

  test('three devices taking turns never report a clash', () => withDevices(['a', 'b', 'c'], async (a, b, c) => {
    const t = a.createTask({ title: 'Relay', status: 'todo' }).task;
    ok(await syncPush(a));
    for (const hub of [b, c, a, c, b]) {
      ok(await syncPull(hub));
      hub.updateTask({ task_id: t.id, next_action: `by ${hub.defaultAgent}` });
      ok(await syncPush(hub));
    }
    for (const hub of [a, b, c]) {
      ok(await syncBoth(hub));
      assert.equal(hub.listTasks()[0].next_action, 'by agent-b');
      assert.equal(hub.listConflicts().length, 0);
    }
  }));

  test('the first claim to reach the shared copy wins, and the other device is told', () => withDevices(['a', 'b'], async (a, b, { bare, work }) => {
    const t = a.createTask({ title: 'One owner', status: 'todo' }).task;
    a.handoffTask({ task_id: t.id, summary: 's', exact_next_steps: 'n' });
    ok(await syncPush(a));
    ok(await syncPull(b));

    // B claims while it is offline.
    setRemote(b, path.join(work, 'gone.git'));
    const offline = ok(await claimTask(b, { task_id: t.id }));
    assert.equal(offline.claim.state, 'provisional');
    assert.match(offline.claim.note, /another device/);
    setRemote(b, bare);

    const first = ok(await claimTask(a, { task_id: t.id }));
    assert.equal(first.claim.state, 'confirmed');

    // Back online, B learns that the task is taken. Nothing but the claim was lost, so the user is not asked to look at it.
    ok(await syncBoth(b));
    assert.equal(b.listTasks()[0].owner_agent, 'agent-a');
    assert.equal(b.listConflicts().length, 0);
    assert.throws(() => b.updateTask({ task_id: t.id, next_action: 'x' }), code('lease_conflict'));
    ok(await syncBoth(a));
    assert.equal(a.listTasks()[0].owner_agent, 'agent-a');

    assert.equal((await claimTask(b, { task_id: t.id, sync: false, force: true, force_reason: 'A is switched off' })).claim.state, 'provisional');
    ok(await syncBoth(b));
    ok(await syncBoth(a));
    assert.equal(a.listTasks()[0].owner_agent, 'agent-b');
    assert.match(a.listRunLogs({ task_id: t.id })[0].summary, /agent-b took over "One owner" while agent-a on dev-a was working on it\. Reason: A is switched off/);
  }));

  test('a claim that was forced away in the meantime is never confirmed', () => withDevices(['a'], async (a) => {
    const t = a.createTask({ title: 'T', status: 'todo' }).task;
    const other = openAs(a.homeDir, 'dev-a', 'claude');
    const take = a.takeoverTask.bind(a);
    try {
      a.takeoverTask = (args) => { const packet = take(args); other.takeoverTask({ task_id: t.id, force: true }); return packet; };
      const res = await claimTask(a, { task_id: t.id });
      assert.deepEqual([res.ok, res.code, res.task.owner_agent], [false, 'claim_lost', 'claude']);
      a.takeoverTask = (args) => { take(args); return { ...other.takeoverTask({ task_id: t.id, force: true }) }; };
      assert.equal((await claimTask(a, { task_id: t.id, force: true })).code, 'claim_lost', 'even if the packet already shows the other owner');
    } finally { other.close(); }
  }));

  for (let i = 1; i <= 3; i += 1) {
    test(`two devices claiming at the same moment never both get a confirmed claim (race ${i} of 3)`, () => withDevices(['a', 'b'], async (a, b) => {
      const t = a.createTask({ title: `Race ${i}`, status: 'todo' }).task;
      ok(await syncPush(a));
      ok(await syncPull(b));
      const results = await Promise.all([a, b].map((h) => claimTask(h, { task_id: t.id }, { timeoutMs: 20000 })));
      assert.equal(results.filter((r) => r.ok && r.claim.state === 'confirmed').length, 1, JSON.stringify(results.map((r) => [r.ok, r.code, r.claim, r.sync_push])));
      assert.ok(['claim_lost', 'lease_conflict'].includes(results.find((r) => !r.ok).code));
      ok(await syncBoth(a));
      ok(await syncBoth(b));
      assert.equal(a.buildResumePacket(t.id).task.owner_device, b.buildResumePacket(t.id).task.owner_device);
    }));
  }

  test('edits saved in the same millisecond on two devices are not skipped', () => withDevices(['a', 'b'], async (a, b) => {
    const sameTime = (hub, id) => hub.db.prepare("UPDATE tasks SET updated_at = '2099-01-01T00:00:00.000Z' WHERE id = ?").run(id);
    const note = a.createTask({ title: 'Note', status: 'todo' }).task;
    const job = a.createTask({ title: 'Job', status: 'todo' }).task;
    ok(await syncPush(a));
    ok(await syncPull(b));
    for (const [hub, text] of [[a, 'FROM_A'], [b, 'FROM_B']]) {
      hub.updateTask({ task_id: note.id, next_action: text });
      hub.takeoverTask({ task_id: job.id });
      sameTime(hub, note.id);
      sameTime(hub, job.id);
    }
    ok(await syncPush(a));
    ok(await syncBoth(b));
    ok(await syncBoth(a));
    for (const hub of [a, b]) {
      assert.equal(hub.buildResumePacket(note.id).task.next_action, 'FROM_B');
      assert.equal(hub.buildResumePacket(job.id).task.owner_agent, 'agent-a', 'the claim that was sent first wins');
    }
    assert.deepEqual(b.listConflicts().map((c) => c.losing.next_action), ['FROM_A']);
  }));

  test('finishing or releasing a task is never lost to a claim without a trace', () => withDevices(['a', 'b'], async (a, b) => {
    const ids = ['done', 'blocked'].map((status) => ({ status, id: a.createTask({ title: status, status: 'todo' }).task.id }));
    ok(await syncPush(a));
    ok(await syncPull(b));
    for (const { status, id } of ids) { a.updateTask({ task_id: id, status }); b.takeoverTask({ task_id: id }); }
    ok(await syncPush(b));
    ok(await syncBoth(a));
    ok(await syncBoth(b));
    for (const { status, id } of ids) {
      assert.equal(a.buildResumePacket(id).task.owner_agent, 'agent-b');
      assert.equal(b.buildResumePacket(id).task.owner_agent, 'agent-b');
      assert.equal(a.listConflicts().find((c) => c.row_id === id)?.losing.status, status);
    }
  }));

  test('a sync with nothing new adds no commit, and an unsent commit goes out later', () => withDevices(['a'], async (a, { bare, work, commits }) => {
    a.createTask({ title: 'T' });
    ok(await syncPush(a));
    const before = commits();
    for (let i = 0; i < 2; i += 1) assert.equal(ok(await syncBoth(a)).push.committed, false);
    assert.equal(commits(), before);

    const repo = path.join(a.homeDir, 'sync-repo');
    fs.writeFileSync(path.join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\necho "closed for now"\nexit 1\n', { mode: 0o755 });
    a.createTask({ title: 'Second' });
    assert.equal((await syncPush(a)).ok, false);
    assert.equal(commits(), before);
    assert.notEqual(git('-C', repo, 'rev-parse', 'HEAD'), git('-C', bare, 'rev-parse', 'main'));
    fs.rmSync(path.join(bare, 'hooks', 'pre-receive'));
    assert.equal(ok(await syncPush(a)).committed, true);
    assert.equal(git('-C', repo, 'rev-parse', 'HEAD'), git('-C', bare, 'rev-parse', 'main'));
    assert.match(git('-C', bare, 'show', 'main:devices/dev-a/state.jsonl'), /Second/);
    assert.ok(work);
  }));

  test('blocked and waiting tasks are free, and unknown projects are refused', () => {
    const home = tempDir();
    const hub = openAs(home, 'dev-x', 'codex');
    try {
      hub.upsertProject({ slug: 'real', name: 'Real' });
      const other = hub.createTask({ title: 'Unrelated', status: 'todo' }).task;
      const t = hub.createTask({ title: 'T', project_slug: 'real' }).task;
      assert.equal(t.lease_active, true);
      const blocked = hub.updateTask({ task_id: t.id, status: 'blocked', blockers: ['waiting'] }).task;
      assert.deepEqual([blocked.lease_expires_at, blocked.lease_active, blocked.owner_agent], [null, false, 'codex']);
      hub.updateTask({ task_id: t.id, next_action: 'note from another agent', agent: 'claude' });
      assert.equal(hub.takeoverTask({ task_id: t.id, agent: 'claude' }).task.owner_agent, 'claude');
      const todo = hub.updateTask({ task_id: t.id, status: 'todo', agent: 'claude' }).task;
      assert.deepEqual([todo.lease_expires_at, todo.owner_agent], [null, '']);

      assert.throws(() => hub.takeoverTask({ project_slug: 'reel', agent: 'claude' }), (e) => e.code === 'unknown_project' && /Known projects: .*real/.test(e.message));
      assert.throws(() => hub.updateTask({ task_id: t.id, project_slug: 'reel' }), code('unknown_project'));
      assert.equal(hub.buildResumePacket(other.id).task.status, 'todo', 'an unrelated task was not claimed');
      hub.saveMemory({ title: 'For all', content: 'c' });
      hub.saveMemory({ title: 'Only real', content: 'c', project_slug: 'real' });
      assert.deepEqual(hub.searchMemory({ project_slug: 'reel' }).map((m) => m.title), ['For all']);
    } finally { hub.close(); removeDir(home); }
  });

  test('rows from before the edit history was added sync without false clashes', () => withDevices(['a', 'b'], async (a, b) => {
    const t = a.createTask({ title: 'Old', status: 'todo' }).task;
    ok(await syncPush(a));
    ok(await syncPull(b));
    b.updateTask({ task_id: t.id, next_action: 'b1' });
    ok(await syncPush(b));
    ok(await syncPull(a));
    for (const hub of [a, b]) {
      hub.db.exec('UPDATE sync_base SET seen_json = NULL; PRAGMA user_version = 2;');
      hub._upgradeDatabase();
    }
    a.updateTask({ task_id: t.id, next_action: 'a2' });
    ok(await syncPush(a));
    ok(await syncBoth(b));
    assert.equal(b.listTasks()[0].next_action, 'a2');
    assert.equal(b.listConflicts().length + a.listConflicts().length, 0);
  }));

  test('changes made in the dashboard are synced', async () => {
    const work = tempDir();
    const bare = path.join(work, 'remote.git');
    git('init', '--bare', '--initial-branch=main', bare);
    const home = path.join(work, 'home');
    saveSyncConfig({ enabled: true, repoUrl: bare, branch: 'main', localRepoDir: path.join(home, 'sync-repo') }, home);
    const srv = await startServer(home, { AGENT_HUB_SYNC_DELAY_MS: '50' });
    const remoteHas = (text) => waitFor(() => { try { return git('-C', bare, 'show', 'main:devices/http-test-dev/state.jsonl').includes(text); } catch { return false; } }, { label: text, timeoutMs: 15000 });
    try {
      const { data } = await srv.post('/api/tasks', { title: 'FROM_DASHBOARD', status: 'todo' });
      await remoteHas('FROM_DASHBOARD');
      await srv.post(`/api/tasks/${data.task.id}`, { next_action: 'EDITED_THERE' }, 'PATCH');
      await srv.post('/api/memories', { title: 'NOTE_THERE', content: 'c' });
      await remoteHas('EDITED_THERE');
      await remoteHas('NOTE_THERE');
      const claim = await srv.post(`/api/tasks/${data.task.id}/takeover`, { agent: 'claude' });
      assert.equal(claim.data.claim.state, 'confirmed');
      assert.equal((await srv.post('/api/tasks/nope/takeover', { agent: 'claude' })).status, 409);
    } finally { await srv.stop(); removeDir(work); }
  });
});
