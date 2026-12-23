import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDailyBackups } from './backup.mjs';
import { AgentHubDB, HUB_VERSION, HubError } from './db.mjs';
import { assertSafeRequest, RequestRejected, SECURITY_HEADERS } from './http_guard.mjs';
import { detectAvailableAgents, runDiscussion, summonAgent } from './summon.mjs';
import { AGENTS } from './agents.mjs';
import { getOptions, holdReason, setOptions, summary } from './queue.mjs';
import { createJob, decidePlan, getJob, getTrial, jobDiff, JobRunner, jobSettings, listJobs, setJobSettings } from './jobs.mjs';
import { checkFile, clientRows } from './clients.mjs';
import { putBack } from './restore.mjs';
import { apply, preview, settingsFiles, undo } from './setup.mjs';
import { runTrial } from './trial.mjs';
import { getRun, listRuns, requestCancel, sweepInterruptedRuns } from './runs.mjs';
import { claimTask, inspectProjectGitState, loadSyncConfig, syncBoth, syncPull, syncPush } from './sync.mjs';
import { reportWindow } from './windows.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const HOST = '127.0.0.1';
const PORT = parseInt(process.env.AGENT_HUB_PORT || '8790', 10) || 8790;

const hub = new AgentHubDB({ agentName: process.env.AGENT_HUB_AGENT || 'web-dashboard' });

const runner = new JobRunner(hub);
const trials = new Map(); // Trials that are running now.
const checks = new Map(); // The last test of each settings file.

// Accepting work and changing its rules is only for the user. The dashboard page sends this browser header and agent tools do not have these actions.
// The dashboard has no login, so a program on this PC that pretends to be a browser could still get past this.
function assertFromDashboard(req) {
  if (req.headers['sec-fetch-site'] !== 'same-origin') throw new HubError('only_user', 'Only the user can do this, on the dashboard.', { status: 403 });
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request body too large.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

// Starts a call and answers straight away with its run id, so the dashboard can follow progress.
function startInBackground(start) {
  return new Promise((resolve, reject) => {
    start((run) => resolve({ ok: true, started: true, run_id: run.id }))
      .then(async (result) => {
        resolve(result);
        await syncPush(hub, { timeoutMs: 12000 });
      })
      .catch(reject);
  });
}

// Changes made through the dashboard go out shortly afterwards, several at a time.
const SYNC_DELAY_MS = Number(process.env.AGENT_HUB_SYNC_DELAY_MS) || 2000;
let syncTimer = null;
function syncSoon(body = {}) {
  if (body.sync === false || syncTimer) return;
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    const res = await syncPush(hub, { timeoutMs: 12000 }).catch(() => null);
    if (res?.busy) syncSoon();
  }, SYNC_DELAY_MS);
  syncTimer.unref();
}

function formatTakeoverPrompt(packet) {
  if (!packet?.ok) return 'No active task found.';
  const lines = [];
  lines.push(`# Agent Takeover Packet`);
  lines.push('');
  if (packet.task.user_instruction) {
    lines.push("## The User's Exact Instruction");
    lines.push(packet.task.user_instruction.split(/\r?\n/).map((l) => `> ${l}`).join('\n'));
    lines.push('');
  }
  if (packet.notice) lines.push(`**Note:** ${packet.notice}\n`);
  if (packet.claim?.state === 'provisional') lines.push(`**This claim is not confirmed.** ${packet.claim.note}\n`);
  if (packet.project) {
    lines.push(`## Project: ${packet.project.name} (\`${packet.project.slug}\`)`);
    if (packet.project.local_path) lines.push(`- **Local path (this device):** \`${packet.project.local_path}\``);
    if (packet.project.repo_url) lines.push(`- **Repo:** ${packet.project.repo_url} (branch \`${packet.task.git_branch || packet.project.default_branch}\`)`);
    if (packet.project.summary) lines.push(`- **Summary:** ${packet.project.summary}`);
    if (packet.project.conventions_md) lines.push(`- **Conventions:** ${packet.project.conventions_md}`);
    lines.push('');
  }
  lines.push(`## Active Task: ${packet.task.title} (\`${packet.task.id}\`)`);
  lines.push(`- **Status:** ${packet.task.status} | **Verification:** ${packet.task.verification_status}`);
  if (packet.task.goal) lines.push(`- **Goal:** ${packet.task.goal}`);
  if (packet.task.next_action) lines.push(`- **Exact Next Action:** ${packet.task.next_action}`);
  if (packet.task.touched_files?.length) lines.push(`- **Touched Files:** ${packet.task.touched_files.map((f) => `\`${f}\``).join(', ')}`);
  if (packet.task.steps?.length) {
    lines.push('\n### Checklist');
    for (const s of packet.task.steps) {
      const box = s.status === 'done' ? 'x' : s.status === 'in_progress' ? '~' : ' ';
      lines.push(`- [${box}] ${s.title}${s.notes ? ` — ${s.notes}` : ''}`);
    }
  }
  if (packet.latest_handoff) {
    const h = packet.latest_handoff;
    lines.push('');
    lines.push(`## Latest Handoff (${h.from_agent} on ${h.from_device} · ${h.reason})`);
    lines.push(`- **Summary:** ${h.summary}`);
    if (h.what_changed) lines.push(`- **What changed:** ${h.what_changed}`);
    lines.push(`- **Exact next steps:** ${h.exact_next_steps}`);
    if (h.open_questions) lines.push(`- **Open questions:** ${h.open_questions}`);
  }
  if (packet.relevant_memories?.length) {
    lines.push('');
    lines.push('## Shared Memories');
    for (const m of packet.relevant_memories.slice(0, 8)) {
      lines.push(`- **[${m.category}] ${m.title}:** ${m.content}`);
    }
  }
  lines.push('');
  lines.push('Please pick up from **Exact Next Action** above without redoing completed steps. When done or pausing, update or hand off the task in `agent-hub`.');
  return lines.join('\n');
}

const server = http.createServer(async (req, res) => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  try {
    assertSafeRequest(req, PORT);
    const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (pathname === '/api/health' && method === 'GET') {
      return json(res, 200, { ok: true, version: HUB_VERSION, device: hub.device, dbPath: hub.dbPath });
    }

    if (pathname === '/api/status' && method === 'GET') {
      const syncCfg = loadSyncConfig(hub.homeDir);
      return json(res, 200, { ok: true, ...hub.getStatus(), sync_config: { enabled: syncCfg.enabled, repoUrl: syncCfg.repoUrl, branch: syncCfg.branch } });
    }

    if (pathname === '/api/sync' && method === 'POST') {
      const body = await readBody(req);
      const mode = String(body.mode || 'both');
      const result = mode === 'pull'
        ? await syncPull(hub)
        : mode === 'push'
          ? await syncPush(hub)
          : await syncBoth(hub);
      return json(res, result.ok ? 200 : 500, result);
    }

    if (pathname === '/api/projects' && method === 'GET') {
      return json(res, 200, { ok: true, projects: hub.listProjects({ status: url.searchParams.get('status') || '' }) });
    }
    if (pathname === '/api/projects' && method === 'POST') {
      const body = await readBody(req);
      const out = hub.upsertProject(body);
      syncSoon(body);
      return json(res, 200, { ok: true, ...out });
    }

    if (pathname === '/api/tasks' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        tasks: hub.listTasks({
          project_slug: url.searchParams.get('project_slug') || '',
          status: url.searchParams.get('status') || '',
          owner_agent: url.searchParams.get('owner_agent') || '',
          limit: Number(url.searchParams.get('limit') || 50),
        }),
      });
    }
    if (pathname === '/api/tasks' && method === 'POST') {
      const body = await readBody(req);
      const out = hub.createTask(body);
      syncSoon(body);
      return json(res, 200, { ok: true, ...out });
    }

    const taskMatch = pathname.match(/^\/api\/tasks\/([a-zA-Z0-9_-]+)(?:\/(handoff|takeover|packet))?$/);
    if (taskMatch) {
      const taskId = taskMatch[1];
      const action = taskMatch[2] || '';
      if (!action && method === 'PATCH') {
        const body = await readBody(req);
        const out = hub.updateTask({ ...body, task_id: taskId });
        syncSoon(body);
        return json(res, 200, { ok: true, ...out });
      }
      if (action === 'packet' && method === 'GET') {
        const packet = hub.buildResumePacket(taskId);
        if (!packet.ok) return json(res, 404, packet);
        return json(res, 200, { ...packet, markdown_prompt: formatTakeoverPrompt(packet) });
      }
      if (action === 'handoff' && method === 'POST') {
        const body = await readBody(req);
        let gitCheck = null;
        const pktBefore = hub.buildResumePacket(taskId);
        if (pktBefore?.ok && pktBefore.project?.local_path) {
          gitCheck = await inspectProjectGitState(pktBefore.project.local_path);
        }
        const out = hub.handoffTask({
          ...body,
          task_id: taskId,
          git_branch: body.git_branch ?? gitCheck?.branch,
          git_commit: body.git_commit ?? gitCheck?.commit,
        });
        const syncRes = body.sync === false ? null : await syncPush(hub, { timeoutMs: 10000 });
        return json(res, 200, {
          ok: true,
          ...out,
          git_check: gitCheck,
          git_sync_warning: gitCheck?.warnings?.length ? gitCheck.warnings.join(' ') : null,
          sync_push: syncRes,
        });
      }
      if (action === 'takeover' && method === 'POST') {
        const body = await readBody(req);
        const packet = await claimTask(hub, { ...body, task_id: taskId });
        return json(res, packet.ok ? 200 : 409, { ...packet, markdown_prompt: packet.ok ? formatTakeoverPrompt(packet) : '' });
      }
    }

    if (pathname === '/api/memories' && method === 'GET') {
      const memories = hub.searchMemory({
        query: url.searchParams.get('q') || '',
        project_slug: url.searchParams.get('project_slug') || '',
        category: url.searchParams.get('category') || '',
        limit: Number(url.searchParams.get('limit') || 40),
      });
      return json(res, 200, { ok: true, memories });
    }
    if (pathname === '/api/memories' && method === 'POST') {
      const body = await readBody(req);
      const out = hub.saveMemory(body);
      syncSoon(body);
      return json(res, 200, { ok: true, ...out });
    }
    const memDelMatch = pathname.match(/^\/api\/memories\/([a-zA-Z0-9_-]+)$/);
    if (memDelMatch && method === 'DELETE') {
      const deleted = hub.deleteMemory(memDelMatch[1], 'web-dashboard');
      syncSoon();
      return json(res, 200, { ok: deleted });
    }

    if (pathname === '/api/logs' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        logs: hub.listRunLogs({
          task_id: url.searchParams.get('task_id') || '',
          project_slug: url.searchParams.get('project_slug') || '',
          limit: Number(url.searchParams.get('limit') || 40),
        }),
      });
    }
    if (pathname === '/api/logs' && method === 'POST') {
      const body = await readBody(req);
      const out = hub.logRun(body);
      syncSoon(body);
      return json(res, 200, { ok: true, ...out });
    }

    if (pathname === '/api/topics' && method === 'GET') {
      return json(res, 200, { ok: true, topics: hub.listTopics() });
    }
    if (pathname === '/api/messages' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        messages: hub.readMessages({
          topic: url.searchParams.get('topic') || '',
          task_id: url.searchParams.get('task_id') || '',
          project_slug: url.searchParams.get('project_slug') || '',
          limit: Number(url.searchParams.get('limit') || 50),
        }),
      });
    }
    if (pathname === '/api/messages' && method === 'POST') {
      const body = await readBody(req);
      const out = hub.postMessage(body);
      const syncRes = body.sync === false ? null : await syncPush(hub, { timeoutMs: 8000 });
      return json(res, 200, { ok: true, ...out, sync_push: syncRes });
    }
    if (pathname === '/api/clients' && method === 'GET') return json(res, 200, { ok: true, ...(await clientRows(hub, { checks })) });
    const setupMatch = pathname.match(/^\/api\/setup\/([a-z-]+)\/(preview|apply|check)$/);
    if (setupMatch && method === 'POST') {
      assertFromDashboard(req);
      const file = settingsFiles().find((f) => f.id === setupMatch[1]);
      if (!file) throw new HubError('not_found', 'This app is not known.', { status: 404 });
      if (setupMatch[2] === 'preview') return json(res, 200, { ok: true, ...preview(file), next: undefined });
      if (setupMatch[2] === 'apply') {
        const { sha } = await readBody(req);
        if (typeof sha !== 'string') throw new HubError('look_first', 'Look at the change before you apply it.', { status: 400 });
        const done = apply(hub.homeDir, file, { expectedSha: sha });
        checks.delete(file.id);
        return json(res, done.change_id ? 200 : 409, { ok: Boolean(done.change_id), ...done, next: undefined, ...(done.change_id ? {} : { error: done.message }) });
      }
      const result = await checkFile(file);
      checks.set(file.id, result);
      return json(res, 200, result);
    }
    const undoMatch = pathname.match(/^\/api\/setup\/(setup_[a-f0-9]+)\/undo$/);
    if (undoMatch && method === 'POST') {
      assertFromDashboard(req);
      return json(res, 200, undo(hub.homeDir, undoMatch[1]));
    }
    if (pathname === '/api/agents' && method === 'GET') {
      const agents = await detectAvailableAgents();
      return json(res, 200, { ok: true, agents });
    }
    if (pathname === '/api/summon' && method === 'POST') {
      const body = await readBody(req);
      if (body.background) {
        const started = await startInBackground((onStart) => summonAgent(hub, body, { onStart }));
        return json(res, started.started ? 202 : started.ok ? 200 : 400, started);
      }
      const result = await summonAgent(hub, body);
      const syncRes = body.sync === false ? null : await syncPush(hub, { timeoutMs: 10000 });
      return json(res, result.ok ? 200 : 400, { ...result, sync_push: syncRes });
    }
    if (pathname === '/api/discuss' && method === 'POST') {
      const body = await readBody(req);
      if (body.background) {
        const started = await startInBackground((onStart) => runDiscussion(hub, body, { onStart }));
        return json(res, started.started ? 202 : started.ok ? 200 : 400, started);
      }
      const result = await runDiscussion(hub, body);
      const syncRes = body.sync === false ? null : await syncPush(hub, { timeoutMs: 12000 });
      return json(res, result.ok ? 200 : 400, { ...result, sync_push: syncRes });
    }

    if (pathname === '/api/jobs' && method === 'GET') {
      const agents = Object.entries(AGENTS).map(([id, a]) => ({ id, name: a.name, trial: getTrial(hub, id), running: trials.has(id) }));
      const settings = hub.listProjects().filter((p) => p.local_path).map((p) => ({ slug: p.slug, name: p.name, ...jobSettings(hub, p.id) }));
      return json(res, 200, { ok: true, jobs: listJobs(hub, { limit: url.searchParams.get('limit') }), agents, settings, options: getOptions(hub), hold: holdReason(hub), summary: summary(hub) });
    }
    if (pathname === '/api/jobs' && method === 'POST') {
      return json(res, 200, { ok: true, job: await createJob(hub, await readBody(req)) });
    }
    if (pathname === '/api/jobs/settings' && method === 'POST') {
      assertFromDashboard(req);
      return json(res, 200, { ok: true, settings: setJobSettings(hub, await readBody(req)) });
    }
    if (pathname === '/api/jobs/options' && method === 'POST') {
      assertFromDashboard(req);
      const { parallel, night_tokens: night, resume } = await readBody(req);
      return json(res, 200, { ok: true, options: setOptions(hub, { parallel, night_tokens: night, ...(resume ? { paused: '', fails: 0 } : {}) }) });
    }
    const planMatch = pathname.match(/^\/api\/jobs\/plan\/(plan_[a-z0-9]+)\/(start|discard)$/);
    if (planMatch && method === 'POST') {
      assertFromDashboard(req);
      return json(res, 200, { ok: true, ...decidePlan(hub, planMatch[1], planMatch[2] === 'start') });
    }
    const trialMatch = pathname.match(/^\/api\/jobs\/trial\/([a-z0-9_-]+)$/);
    if (trialMatch && method === 'POST') {
      assertFromDashboard(req);
      const agent = trialMatch[1];
      if (!AGENTS[agent]) throw new HubError('bad_agent', 'Unknown agent.', { status: 404 });
      if (!trials.has(agent)) trials.set(agent, runTrial(hub, agent, { signal: closing.signal }).catch(() => {}).finally(() => trials.delete(agent)));
      return json(res, 202, { ok: true });
    }
    const jobMatch = pathname.match(/^\/api\/jobs\/(job_[a-z0-9]+)(?:\/(accept|reject|stop|retry|undo|diff))?$/);
    if (jobMatch) {
      const [, id, action] = jobMatch;
      if (method === 'GET' && !action) return json(res, 200, { ok: true, job: getJob(hub, id) });
      if (method === 'GET' && action === 'diff') return json(res, 200, { ok: true, diff: await jobDiff(hub, id) });
      if (method === 'POST' && action && action !== 'diff') {
        assertFromDashboard(req);
        return json(res, 200, { ok: true, job: await runner[action](id) });
      }
    }

    if (pathname === '/api/runs' && method === 'GET') {
      return json(res, 200, {
        ok: true,
        runs: listRuns(hub, { status: url.searchParams.get('status') || '', limit: Number(url.searchParams.get('limit') || 20) }),
      });
    }
    const runMatch = pathname.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)$/);
    if (runMatch && method === 'GET') {
      const run = getRun(hub, runMatch[1]);
      return run ? json(res, 200, { ok: true, run }) : json(res, 404, { ok: false, error: 'Run not found.' });
    }

    const filesMatch = pathname.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)\/files$/);
    if (filesMatch && method === 'POST') {
      assertFromDashboard(req);
      return json(res, 200, { ok: true, ...(await putBack(hub, filesMatch[1], (await readBody(req)).to)) });
    }
    const cancelMatch = pathname.match(/^\/api\/runs\/([a-zA-Z0-9_-]+)\/cancel$/);
    if (cancelMatch && method === 'POST') {
      const ok = requestCancel(hub, cancelMatch[1]);
      return json(res, ok ? 200 : 409, ok ? { ok } : { ok, error: 'That call is no longer running.' });
    }
    const dismissMatch = pathname.match(/^\/api\/(runs|conflicts)\/([a-zA-Z0-9_-]+)\/dismiss$/);
    if (dismissMatch && method === 'POST') {
      return json(res, 200, { ok: hub.dismiss(dismissMatch[1] === 'runs' ? 'agent_runs' : 'sync_conflicts', dismissMatch[2]) });
    }
    if (pathname === '/api/conflicts' && method === 'GET') {
      return json(res, 200, { ok: true, conflicts: hub.listConflicts({ includeDismissed: url.searchParams.get('all') === '1' }) });
    }

    // Static dashboard
    if (method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, rel);
      if (full.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        const ext = path.extname(full).toLowerCase();
        const mime = ext === '.html' ? 'text/html; charset=utf-8'
          : ext === '.js' ? 'application/javascript; charset=utf-8'
          : ext === '.css' ? 'text/css; charset=utf-8'
          : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
        return fs.createReadStream(full).pipe(res);
      }
    }
    return json(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    if (err instanceof RequestRejected) return json(res, err.status, { ok: false, code: err.code, error: err.message });
    if (err instanceof HubError) return json(res, err.status, { ok: false, code: err.code, error: err.message, ...err.extra });
    if (err instanceof SyntaxError) return json(res, 400, { ok: false, code: 'bad_json', error: 'The request body is not valid JSON.' });
    return json(res, 500, { ok: false, error: err.message || String(err) });
  }
});

sweepInterruptedRuns(hub);
startDailyBackups(hub);
reportWindow(hub);

const closing = new AbortController();
server.listen(PORT, HOST, () => {
  runner.start();
  console.log(`Agent Hub Dashboard running at http://${HOST}:${PORT}`);
  console.log(`Database: ${hub.dbPath} (device: ${hub.device.deviceId})`);
});

// Calls that are still running are cancelled first, so they are on record and no agent program is left behind.
let stopping = false;
async function shutDown() {
  if (stopping) return;
  stopping = true;
  server.close();
  try {
    closing.abort();
    await Promise.race([Promise.all([runner.close(), ...trials.values()]), new Promise((r) => setTimeout(r, 6000))]); // Jobs carry on after the next start.
    const running = () => hub.db.prepare("SELECT 1 FROM agent_runs WHERE status = 'pending' AND host_pid = ? LIMIT 1").get(process.pid);
    hub.db.prepare("UPDATE agent_runs SET cancel_requested = 1 WHERE status = 'pending' AND host_pid = ?").run(process.pid);
    for (let i = 0; i < 70 && running(); i += 1) await new Promise((r) => setTimeout(r, 100));
  } catch {}
  hub.close();
  process.exit(0);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, shutDown); // SIGHUP: the console window was closed.
if (process.env.AGENT_HUB_STOP_WITH_PARENT) {
  delete process.env.AGENT_HUB_STOP_WITH_PARENT;
  process.stdin.on('end', shutDown).on('error', shutDown).resume(); // The tray program closed, or was closed.
}
