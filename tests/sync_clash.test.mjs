import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { saveSyncConfig, syncBoth, syncPull, syncPush } from '../src/sync.mjs';
import { removeDir, tempDir } from './helpers/util.mjs';

function openAs(home, device, agent) {
  process.env.AGENT_HUB_DEVICE_ID = device;
  try { return new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: agent }); } finally { delete process.env.AGENT_HUB_DEVICE_ID; }
}

test('when two devices edit the same task, the losing edit is kept once', async () => {
  const work = tempDir();
  const bare = path.join(work, 'remote.git');
  const homes = ['A', 'B'].map((n) => path.join(work, n));
  execFileSync('git', ['init', '--bare', '--initial-branch=main', bare], { windowsHide: true });
  for (const h of homes) saveSyncConfig({ enabled: true, repoUrl: bare, branch: 'main', localRepoDir: path.join(h, 'sync-repo') }, h);
  const a = openAs(homes[0], 'dev-a', 'codex');
  const b = openAs(homes[1], 'dev-b', 'claude');
  const ok = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
  try {
    const t = a.createTask({ title: 'Shared', status: 'todo' }).task;
    ok(await syncPush(a));
    ok(await syncPull(b));

    // Taking turns is not a clash.
    b.updateTask({ task_id: t.id, next_action: 'from B' });
    ok(await syncPush(b));
    ok(await syncPull(a));
    a.updateTask({ task_id: t.id, next_action: 'A after seeing B' });
    a.updateTask({ task_id: t.id, next_action: 'A again' });
    ok(await syncPush(a));
    ok(await syncPull(b));
    assert.equal(a.listConflicts().length + b.listConflicts().length, 0);

    // Both edit without seeing each other. B makes more edits, so B wins.
    a.updateTask({ task_id: t.id, next_action: 'A_LOST_EDIT' });
    b.updateTask({ task_id: t.id, next_action: 'B one' });
    b.updateTask({ task_id: t.id, next_action: 'B_WINS' });
    ok(await syncPush(a));
    ok(await syncBoth(b));
    ok(await syncBoth(a));
    ok(await syncBoth(b));
    assert.equal(a.listTasks()[0].next_action, 'B_WINS');
    assert.equal(b.listTasks()[0].next_action, 'B_WINS');
    const kept = a.listConflicts();
    assert.equal(kept.length, 1);
    assert.equal(kept[0].losing.next_action, 'A_LOST_EDIT');
    assert.equal(kept[0].winning.next_action, 'B_WINS');
    assert.ok(a.getStatus().attention.some((x) => x.type === 'sync_conflict'));
    assert.equal(a.dismiss('sync_conflicts', kept[0].id), true);
    ok(await syncBoth(a));
    assert.equal(a.listConflicts().length, 0, 'a dismissed clash does not come back');
  } finally {
    a.close();
    b.close();
    removeDir(work);
  }
});
