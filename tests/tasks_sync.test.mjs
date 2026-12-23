import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { removeDir, runModule, srcUrl, startServer, tempDir } from './helpers/util.mjs';

function openAs(home, device, agent = 'tester') {
  process.env.AGENT_HUB_DEVICE_ID = device;
  try { return new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: agent }); } finally { delete process.env.AGENT_HUB_DEVICE_ID; }
}
const code = (c) => (e) => e.code === c;
const expireLease = (hub, id) => hub.db.prepare("UPDATE tasks SET lease_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(id);

test('when separate processes race for one task, exactly one gets it', async () => {
  const home = tempDir();
  const hub = openAs(home, 'dev');
  try {
    for (let i = 0; i < 3; i += 1) {
      const task = hub.createTask({ title: `Race ${i}`, status: 'todo' }).task;
      const startAt = Date.now() + 900;
      const racers = ['codex', 'claude', 'gemini', 'antigravity'].map((agent) => runModule(`
        import { AgentHubDB } from ${JSON.stringify(srcUrl('db.mjs'))};
        process.env.AGENT_HUB_DEVICE_ID = 'dev';
        const hub = new AgentHubDB({ homeDir: ${JSON.stringify(home)}, dbPath: ${JSON.stringify(path.join(home, 'hub.db'))}, agentName: '${agent}' });
        while (Date.now() < ${startAt}) {}
        const r = hub.takeoverTask({ task_id: '${task.id}' });
        console.log(JSON.stringify({ agent: '${agent}', ok: r.ok, locked: r.locked }));`).done);
      const results = (await Promise.all(racers)).map((r) => { assert.equal(r.code, 0, r.err); return JSON.parse(r.out); });
      const winners = results.filter((r) => r.ok);
      assert.equal(winners.length, 1, JSON.stringify(results));
      assert.equal(results.filter((r) => r.locked).length, 3);
      assert.equal(hub.listTasks()[0].owner_agent, winners[0].agent);
      assert.equal(hub.listTasks()[0].version, 2);
    }
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('only the owner can change a task in progress, unless forced', () => {
  const home = tempDir();
  const hub = openAs(home, 'dev');
  try {
    const t = hub.createTask({ title: 'T', agent: 'codex' }).task;
    assert.throws(() => hub.updateTask({ task_id: t.id, status: 'done', agent: 'claude' }), code('lease_conflict'));
    assert.throws(() => hub.handoffTask({ task_id: t.id, summary: 's', exact_next_steps: 'n', agent: 'claude' }), code('lease_conflict'));
    assert.equal(hub.listTasks()[0].version, 1, 'a refused change leaves nothing behind');
    assert.equal(hub.updateTask({ task_id: t.id, current_step: 'mine', agent: 'codex' }).task.version, 2);
    assert.throws(() => hub.updateTask({ task_id: t.id, current_step: 'x', agent: 'codex', expected_version: 1 }), code('version_conflict'));
    assert.equal(hub.updateTask({ task_id: t.id, current_step: 'x', agent: 'codex', expected_version: 2 }).task.version, 3);

    const forced = hub.updateTask({ task_id: t.id, blockers: ['note'], agent: 'claude', force: true }).task;
    assert.equal(forced.owner_agent, 'codex', 'a forced note does not steal the task');

    // A comment on a task whose owner has gone quiet must not make the owner look active again.
    expireLease(hub, t.id);
    const noted = hub.updateTask({ task_id: t.id, next_action: 'comment', agent: 'claude' }).task;
    assert.equal(noted.lease_active, false);
    assert.equal(noted.lease_expired, true);
    assert.equal(noted.owner_agent, 'codex');
    const started = hub.updateTask({ task_id: t.id, status: 'in_progress', agent: 'claude' }).task;
    assert.equal(started.owner_agent, 'claude');
    assert.equal(started.lease_active, true);

    assert.match(hub.takeoverTask({ task_id: t.id, agent: 'claude' }).notice, /already held this task/);
    assert.equal(hub.takeoverTask({ task_id: t.id, agent: 'gemini' }).locked, true);
    assert.equal(hub.takeoverTask({ task_id: t.id, agent: 'gemini', force: true }).task.owner_agent, 'gemini');
  } finally {
    hub.close();
    removeDir(home);
  }
});

test("the user's exact words travel with every handoff and takeover", async () => {
  const home = tempDir();
  const srv = await startServer(home);
  const words = 'do NOT touch the login page!!\nmake it "really good" お願い';
  try {
    const { data } = await srv.post('/api/tasks', { title: 'T', agent: 'codex', user_instruction: words });
    const id = data.task.id;
    assert.equal(data.task.user_instruction, words);
    const clash = await srv.post(`/api/tasks/${id}`, { agent: 'codex', user_instruction: 'something else' }, 'PATCH');
    assert.equal(clash.status, 409);
    assert.equal(clash.data.code, 'instruction_exists');
    const ho = await srv.post(`/api/tasks/${id}/handoff`, { agent: 'codex', summary: 's', exact_next_steps: 'n', sync: false });
    assert.equal(ho.data.task.user_instruction, words);
    const take = await srv.post(`/api/tasks/${id}/takeover`, { agent: 'claude', sync: false });
    assert.equal(take.data.task.user_instruction, words);
    assert.ok(take.data.markdown_prompt.includes('> do NOT touch the login page!!\n> make it "really good" お願い'));
    const denied = await srv.post(`/api/tasks/${id}`, { status: 'done' }, 'PATCH');
    assert.equal(denied.status, 409);
    assert.equal(denied.data.code, 'lease_conflict');
    assert.equal((await srv.post(`/api/tasks/${id}`, { status: 'done', force: true }, 'PATCH')).data.task.status, 'done');
  } finally {
    await srv.stop();
    removeDir(home);
  }
});

test('quiet and forgotten tasks are pointed out', () => {
  const home = tempDir();
  const hub = openAs(home, 'dev');
  try {
    const type = (id) => hub.getStatus().attention.find((a) => a.task_id === id)?.type;
    const t = hub.createTask({ title: 'T', agent: 'codex' }).task;
    assert.equal(type(t.id), undefined);
    expireLease(hub, t.id);
    assert.equal(type(t.id), 'expired_lease');
    hub.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(new Date(Date.now() - 8 * 86400000).toISOString(), t.id);
    assert.equal(type(t.id), 'abandoned');
    hub.handoffTask({ task_id: t.id, summary: 's', exact_next_steps: 'n', agent: 'claude' });
    assert.equal(type(t.id), 'waiting_handoff');
    hub.updateTask({ task_id: t.id, status: 'done' });
    assert.equal(type(t.id), undefined);
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('one bad synced record does not block the rest', () => {
  const home = tempDir();
  const hub = openAs(home, 'dev-a');
  try {
    hub.upsertProject({ slug: 'same-name' });
    const meta = { version: 1, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z', updated_by_agent: 'x', updated_by_device: 'dev-b' };
    const res = hub.mergeIncomingRecords([
      { table: 'projects', row: { id: 'proj_other', slug: 'same-name', name: 'Clash', ...meta } },
      { table: 'task_instructions', row: { id: 'task_1', instruction: 'hi', 'x) VALUES (1); DROP TABLE tasks; --': 1, ...meta } },
      { table: 'sync_meta', row: { id: 'x', key: 'evil', value: '1' } },
    ]);
    assert.deepEqual([res.applied, res.conflicts], [1, 1]);
    assert.equal(hub.listConflicts()[0].reason, 'could_not_apply');
    assert.equal(hub.listTasks().length, 0, 'the tasks table is still there');
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('only one process uses the sync folder at a time, and a crashed one does not block it forever', async () => {
  const home = tempDir();
  const hub = openAs(home, 'dev');
  try {
    assert.equal(hub.tryLock('sync', 'one', 60000), true);
    const other = await runModule(`
      import { AgentHubDB } from ${JSON.stringify(srcUrl('db.mjs'))};
      import { saveSyncConfig, syncPush } from ${JSON.stringify(srcUrl('sync.mjs'))};
      const home = ${JSON.stringify(home)};
      saveSyncConfig({ enabled: true, repoUrl: home + '/none.git' }, home);
      const hub = new AgentHubDB({ homeDir: home, dbPath: home + '/hub.db' });
      console.log(JSON.stringify(await syncPush(hub, { timeoutMs: 500 })));`).done;
    const res = JSON.parse(other.out);
    assert.equal(res.busy, true);
    assert.match(res.error, /saved on this PC/);
    hub.unlock('sync', 'wrong-token');
    assert.equal(hub.tryLock('sync', 'two', 60000), false);
    hub.db.prepare('UPDATE hub_locks SET expires_at = 1').run();
    assert.equal(hub.tryLock('sync', 'two', 60000), true);
  } finally {
    hub.close();
    removeDir(home);
  }
});
