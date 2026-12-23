import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentHubDB } from '../src/db.mjs';
import { detectAvailableAgents, runDiscussion, summonAgent } from '../src/summon.mjs';
import { inspectProjectGitState, saveSyncConfig, syncBoth, syncPull, syncPush } from '../src/sync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempSafe(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {}
}

test('SQLite WAL, FTS5 memory search, secret redaction, and full cross-agent/cross-device takeover', () => {
  const dirA = mkTempDir('agent-hub-devA-');
  const dirB = mkTempDir('agent-hub-devB-');
  try {
    process.env.AGENT_HUB_DEVICE_ID = 'device-laptop-a';
    const dbA = new AgentHubDB({ homeDir: dirA, dbPath: path.join(dirA, 'hub.db'), agentName: 'antigravity' });

    // 1. Register project on Device A
    const pRes = dbA.upsertProject({
      slug: 'sample-app',
      name: 'All in one',
      local_path: 'C:\\Projects\\sample-app',
      repo_url: 'https://github.com/example/sample-app.git',
      tech_stack: ['Node', 'HTML'],
      conventions_md: 'Use agy-node --check before restarting.',
    });
    assert.equal(pRes.project.slug, 'sample-app');
    assert.equal(pRes.project.local_path, 'C:\\Projects\\sample-app');

    // 2. Save memory with leaked secrets -> verify auto-redaction
    const mRes = dbA.saveMemory({
      project_slug: 'sample-app',
      category: 'pitfall',
      title: 'GPU VRAM handoff and API key note',
      content: 'RTX 4060 has 8GB VRAM. Never leak AIz' + 'aSyD12345678901234567890123456789012 or gho' + '_1234567890abcdefghijklmno!',
      tags: ['vram', 'rtx4060', 'wan2.2'],
    });
    assert.ok(mRes.redacted.length >= 2, 'Expected both Google API key and GitHub token to be redacted');
    assert.ok(!mRes.memory.content.includes('AIz' + 'aSyD'), 'Raw Google key must not be stored');
    assert.ok(!mRes.memory.content.includes('gho' + '_12345'), 'Raw GitHub token must not be stored');
    assert.ok(mRes.memory.content.includes('[REDACTED_SECRET]'));

    // 3. FTS5 search works
    const found = dbA.searchMemory({ query: 'RTX 4060 VRAM' });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, mRes.memory.id);

    // 4. Create task & log run
    const tRes = dbA.createTask({
      project_slug: 'sample-app',
      title: 'Add Accurate mode toggle',
      goal: 'Add observation-bound click guard and post-action verification.',
      steps: [
        { title: 'Edit HTML toggles', status: 'done' },
        { title: 'Implement pixel diff guard', status: 'in_progress' },
      ],
      next_action: 'Finish verifyPostActionChange in control.js',
      git_branch: 'main',
      touched_files: ['public/index.html', 'public/control.js'],
    });
    dbA.logRun({
      task_id: tRes.task.id,
      kind: 'test',
      summary: 'agy-node --check passed',
      exit_code: 0,
    });

    // 5. While leased by Antigravity on Device A, Claude cannot take over without force
    const blocked = dbA.takeoverTask({ task_id: tRes.task.id, agent: 'claude-code' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.locked, true);

    // 6. Antigravity hands off cleanly
    const ho = dbA.handoffTask({
      task_id: tRes.task.id,
      summary: 'UI toggles updated; pixel diff helpers drafted.',
      what_changed: 'Removed Dry-run/PTT, added Accurate mode.',
      exact_next_steps: 'Run live verification on 127.0.0.1:8788 and tag v1.2.0.',
      reason: 'quota_limit',
      to_agent: 'claude-code',
    });
    assert.equal(ho.task.status, 'handed_off');
    assert.equal(ho.task.owner_agent, '');

    // 7. Simulate sync export -> merge onto Device B
    const exportedA = dbA.exportRowsForDevice('device-laptop-a');
    assert.ok(exportedA.length >= 6);

    process.env.AGENT_HUB_DEVICE_ID = 'device-desktop-b';
    const dbB = new AgentHubDB({ homeDir: dirB, dbPath: path.join(dirB, 'hub.db'), agentName: 'claude-code' });
    const mergeRes = dbB.mergeIncomingRecords(exportedA);
    assert.equal(mergeRes.applied, exportedA.length);

    // Map Device B's own local path for the same project
    dbB.upsertProject({ slug: 'sample-app', local_path: 'D:\\Code\\sample-app' });

    // 8. Claude on Device B takes over latest handed-off task without specifying task_id
    const pkt = dbB.takeoverTask({ agent: 'claude-code' });
    assert.equal(pkt.ok, true);
    assert.equal(pkt.task.id, tRes.task.id);
    assert.equal(pkt.task.status, 'in_progress');
    assert.equal(pkt.task.owner_agent, 'claude-code');
    assert.equal(pkt.task.owner_device, 'device-desktop-b');
    assert.equal(pkt.project.local_path, 'D:\\Code\\sample-app');
    assert.equal(pkt.latest_handoff.reason, 'quota_limit');
    assert.equal(pkt.latest_handoff.accepted_by_agent, 'claude-code');
    assert.equal(pkt.relevant_memories.length, 1);
    assert.equal(pkt.recent_run_logs.length, 1);

    dbA.close();
    dbB.close();
  } finally {
    delete process.env.AGENT_HUB_DEVICE_ID;
    rmTempSafe(dirA);
    rmTempSafe(dirB);
  }
});

test('Conflict-free multi-device Git sync via bare local remote (simulating private GitHub repo)', async () => {
  const work = mkTempDir('agent-hub-gitsync-');
  const bareRepo = path.join(work, 'remote.git');
  const homeA = path.join(work, 'homeA');
  const homeB = path.join(work, 'homeB');
  try {
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bareRepo], { windowsHide: true });

    saveSyncConfig({ enabled: true, mode: 'git', repoUrl: bareRepo, branch: 'main', localRepoDir: path.join(homeA, 'sync-repo') }, homeA);
    saveSyncConfig({ enabled: true, mode: 'git', repoUrl: bareRepo, branch: 'main', localRepoDir: path.join(homeB, 'sync-repo') }, homeB);

    process.env.AGENT_HUB_DEVICE_ID = 'dev-a';
    const dbA = new AgentHubDB({ homeDir: homeA, dbPath: path.join(homeA, 'hub.db'), agentName: 'antigravity' });
    const t = dbA.createTask({ title: 'Cross-device test task', next_action: 'Take over on Device B' }).task;
    dbA.handoffTask({ task_id: t.id, summary: 'Ready for Device B', exact_next_steps: 'Verify on Device B', reason: 'switch_device' });
    const pushA = await syncPush(dbA);
    assert.equal(pushA.ok, true, pushA.error);
    assert.equal(pushA.committed, true);

    // Device B also writes its own independent memory before pulling -> verify ZERO merge conflicts!
    process.env.AGENT_HUB_DEVICE_ID = 'dev-b';
    const dbB = new AgentHubDB({ homeDir: homeB, dbPath: path.join(homeB, 'hub.db'), agentName: 'codex' });
    dbB.saveMemory({ title: 'Device B note', content: 'Device B has 32GB RAM', category: 'fact' });
    const syncB = await syncBoth(dbB);
    assert.equal(syncB.ok, true, JSON.stringify(syncB));
    assert.ok(syncB.pull.applied >= 2);

    const pktB = dbB.takeoverTask({ agent: 'codex' });
    assert.equal(pktB.ok, true);
    assert.equal(pktB.task.title, 'Cross-device test task');
    const pushB2 = await syncPush(dbB);
    assert.equal(pushB2.ok, true);

    // Device A pulls back Device B's memory + takeover ownership
    process.env.AGENT_HUB_DEVICE_ID = 'dev-a';
    const pullA = await syncPull(dbA);
    assert.equal(pullA.ok, true, pullA.error);
    assert.ok(pullA.applied >= 2);
    const taskOnA = dbA.listTasks()[0];
    assert.equal(taskOnA.owner_agent, 'codex');
    assert.equal(taskOnA.owner_device, 'dev-b');
    const memOnA = dbA.searchMemory({ query: '32GB RAM' });
    assert.equal(memOnA.length, 1);

    // Verify auto-generated HANDOFF.md exists in sync repo with merged multi-device content
    const handoffMdPath = path.join(homeB, 'sync-repo', 'HANDOFF.md');
    assert.equal(fs.existsSync(handoffMdPath), true, 'HANDOFF.md should be auto-generated');
    const handoffMd = fs.readFileSync(handoffMdPath, 'utf8');
    assert.ok(handoffMd.includes('Cross-device test task'));
    assert.ok(handoffMd.includes('32GB RAM'));

    dbA.close();
    dbB.close();
  } finally {
    delete process.env.AGENT_HUB_DEVICE_ID;
    rmTempSafe(work);
  }
});

test('inspectProjectGitState detects uncommitted and unpushed project changes cleanly', async () => {
  const dir = mkTempDir('agent-hub-gitcheck-');
  try {
    execFileSync('git', ['init', '-b', 'main', dir], { windowsHide: true });
    fs.writeFileSync(path.join(dir, 'index.js'), 'console.log(1);\n', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.'], { windowsHide: true });
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init'], { windowsHide: true });
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'dirty\n', 'utf8');

    const check = await inspectProjectGitState(dir);
    assert.equal(check.isGitRepo, true);
    assert.equal(check.branch, 'main');
    assert.ok(check.commit.length >= 6);
    assert.equal(check.uncommittedCount, 1);
    assert.equal(check.cleanAndPushed, false);
    assert.ok(check.warnings.some((w) => w.includes('uncommitted')));
  } finally {
    rmTempSafe(dir);
  }
});

test('MCP JSON-RPC stdio server exposes all tools and executes end-to-end handoff/takeover', async () => {
  const tmpHome = mkTempDir('agent-hub-mcp-');
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp_server.mjs')], {
    env: {
      ...process.env,
      AGENT_HUB_HOME: tmpHome,
      AGENT_HUB_DB_PATH: path.join(tmpHome, 'hub.db'),
      AGENT_HUB_AGENT: 'antigravity',
      AGENT_HUB_DEVICE_ID: 'mcp-test-dev',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`RPC timeout on ${method}`)), 8000);
    pending.set(id, (msg) => { clearTimeout(t); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'agent-hub');

    const list = await rpc(2, 'tools/list');
    assert.equal(list.result.tools.length, 21);

    const pm = await rpc(20, 'tools/call', {
      name: 'post_message',
      arguments: { topic: 'design', to_agent: 'codex', kind: 'proposal', body: 'Use WAL mode + JSONL sync.', sync: false },
    });
    assert.equal(JSON.parse(pm.result.content[0].text).ok, true);

    const rm = await rpc(21, 'tools/call', {
      name: 'read_messages',
      arguments: { topic: 'design', sync: false },
    });
    assert.equal(JSON.parse(rm.result.content[0].text).messages.length, 1);

    const av = await rpc(22, 'tools/call', {
      name: 'list_available_agents',
      arguments: {},
    });
    const availObj = JSON.parse(av.result.content[0].text);
    assert.equal(availObj.ok, true);
    assert.ok('codex' in availObj.agents && 'antigravity' in availObj.agents && 'ollama' in availObj.agents);

    const ct = await rpc(3, 'tools/call', {
      name: 'create_task',
      arguments: { title: 'Stdio test task', next_action: 'Hand off now', sync: false },
    });
    const created = JSON.parse(ct.result.content[0].text);
    assert.equal(created.ok, true);

    const ho = await rpc(4, 'tools/call', {
      name: 'handoff_task',
      arguments: {
        task_id: created.task.id,
        summary: 'Finished part 1',
        exact_next_steps: 'Complete part 2',
        sync: false,
      },
    });
    assert.equal(JSON.parse(ho.result.content[0].text).task.status, 'handed_off');

    const tk = await rpc(5, 'tools/call', {
      name: 'takeover_task',
      arguments: { agent: 'gemini-cli', sync: false },
    });
    const pkt = JSON.parse(tk.result.content[0].text);
    assert.equal(pkt.ok, true);
    assert.equal(pkt.task.owner_agent, 'gemini-cli');
    assert.equal(pkt.latest_handoff.exact_next_steps, 'Complete part 2');
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 150));
    rmTempSafe(tmpHome);
  }
});

test('HTTP Dashboard REST API serves status, tasks, memories, and takeover prompt on isolated port', async () => {
  const tmpHome = mkTempDir('agent-hub-http-');
  const port = 18790;
  const child = spawn(process.execPath, [path.join(ROOT, 'src', 'http_server.mjs')], {
    env: {
      ...process.env,
      AGENT_HUB_HOME: tmpHome,
      AGENT_HUB_DB_PATH: path.join(tmpHome, 'hub.db'),
      AGENT_HUB_PORT: String(port),
      AGENT_HUB_DEVICE_ID: 'http-test-dev',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (r.ok) { ready = true; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'HTTP dashboard failed to start');

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('Agent Hub'));

    const created = await (await fetch(`http://127.0.0.1:${port}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'HTTP test task', next_action: 'Test copy prompt' }),
    })).json();
    assert.equal(created.ok, true);

    const pkt = await (await fetch(`http://127.0.0.1:${port}/api/tasks/${created.task.id}/packet`)).json();
    assert.equal(pkt.ok, true);
    assert.ok(pkt.markdown_prompt.includes('# Agent Takeover Packet'));
    assert.ok(pkt.markdown_prompt.includes('Test copy prompt'));

    const posted = await (await fetch(`http://127.0.0.1:${port}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'review', from_agent: 'antigravity', to_agent: 'codex', body: 'Review auth flow?', sync: false }),
    })).json();
    assert.equal(posted.ok, true);
    const msgs = await (await fetch(`http://127.0.0.1:${port}/api/messages?topic=review`)).json();
    assert.equal(msgs.messages.length, 1);
    assert.equal(msgs.messages[0].body, 'Review auth flow?');

    const agents = await (await fetch(`http://127.0.0.1:${port}/api/agents`)).json();
    assert.equal(agents.ok, true);
    assert.ok(agents.agents.codex !== undefined);
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 150));
    rmTempSafe(tmpHome);
  }
});

test('runDiscussion runs blind independent Round 1, masks names in Round 2+, supports modes/chairman, and stops early on consensus', async () => {
  const tmpHome = mkTempDir('agent-hub-discuss-');
  try {
    process.env.AGENT_HUB_DEVICE_ID = 'discuss-dev';
    const db = new AgentHubDB({ homeDir: tmpHome, dbPath: path.join(tmpHome, 'hub.db'), agentName: 'antigravity' });

    const seenPrompts = [];
    const res = await runDiscussion(
      db,
      {
        agents: ['codex', 'claude'],
        topic: 'db-schema',
        prompt: 'Should we use UUIDs or integer IDs for multi-device sync?',
        max_rounds: 4,
        mode: 'senate',
        blind: true,
        max_words: 150,
        chairman: 'ollama',
      },
      {
        runnerOverride: async ({ target, role, round, prompt }) => {
          seenPrompts.push({ target, role: role || 'participant', round, prompt });
          if (role === 'chairman') {
            return { reply: 'Synthesized decision: use prefixed random IDs + LWW versioning. No remaining dissent.', runner: 'ollama:test' };
          }
          if (round === 1 && target === 'codex') {
            return { reply: 'UNIQUE_CODEX_R1_TOKEN: Use prefixed random IDs to avoid collisions.\nCONSENSUS: NEEDS_DISCUSSION', runner: 'codex' };
          }
          if (round === 1 && target === 'claude') {
            return { reply: 'UNIQUE_CLAUDE_R1_TOKEN: Random IDs plus version + updated_at LWW.\nCONSENSUS: NEEDS_DISCUSSION', runner: 'claude' };
          }
          return { reply: 'Confirmed: prefixed random IDs + version/updated_at LWW is optimal.\nCONSENSUS: AGREED', runner: target };
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.mode, 'senate');
    assert.equal(res.blind, true);
    assert.equal(res.max_words, 150);
    assert.equal(res.chairman, 'ollama');
    assert.ok(res.alias_map && Object.keys(res.alias_map).length === 2);
    assert.equal(res.consensus_reached, true);
    assert.equal(res.rounds_completed, 2, 'Should stop early on round 2 instead of running all 4 rounds');
    assert.equal(res.transcript.length, 4);
    assert.equal(res.decision_message.kind, 'decision');
    assert.ok(res.decision_message.body.includes('Consensus reached in round 2/4'));
    assert.ok(res.decision_message.body.includes('Blind alias reveal:'));
    assert.ok(res.decision_message.body.includes('Synthesized decision:'));

    // Verify Round 1 independence: Claude's R1 prompt MUST NOT contain Codex's R1 reply
    const claudeR1 = seenPrompts.find((p) => p.round === 1 && p.target === 'claude');
    assert.ok(claudeR1, 'Expected Claude Round 1 prompt');
    assert.equal(claudeR1.prompt.includes('UNIQUE_CODEX_R1_TOKEN'), false, 'Blind Round 1 must hide peer Round 1 answers');
    assert.ok(claudeR1.prompt.includes('around 150 words'), 'Soft max_words cap should be injected');

    // Verify Round 2 anonymous masking: real vendor names must NOT appear in peer history
    const codexR2 = seenPrompts.find((p) => p.round === 2 && p.target === 'codex');
    assert.ok(codexR2.prompt.includes('UNIQUE_CLAUDE_R1_TOKEN'), 'Round 2 must include Round 1 answers');
    assert.equal(/\bclaude\b/i.test(codexR2.prompt), false, 'Blind Round 2 must mask real peer agent names');

    const msgs = db.readMessages({ topic: 'db-schema', limit: 20 });
    // 1 opening proposal + 4 agent turns + 1 decision = 6
    assert.equal(msgs.length, 6);
    db.close();
  } finally {
    delete process.env.AGENT_HUB_DEVICE_ID;
    rmTempSafe(tmpHome);
  }
});
