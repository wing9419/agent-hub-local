import readline from 'node:readline';
import { startDailyBackups } from './backup.mjs';
import { trackClient } from './clients.mjs';
import { AgentHubDB, HUB_VERSION, HubError } from './db.mjs';
import { detectAvailableAgents, runDiscussion, summonAgent, withLastCall } from './summon.mjs';
import { createJob, getJob, listJobs, planJobs } from './jobs.mjs';
import { sweepInterruptedRuns } from './runs.mjs';
import { claimTask, inspectProjectGitState, syncBoth, syncPull, syncPush } from './sync.mjs';
import { TOOLS } from './tools.mjs';
import { oldCodeNotice, reportWindow } from './windows.mjs';

const hub = new AgentHubDB();
sweepInterruptedRuns(hub);
startDailyBackups(hub);
reportWindow(hub);
const app = trackClient(hub);
let toldOldCode = false;

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: '2.0', id, error: err });
}

function makeTextResult(obj, isError = false) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'hub_status': {
      let syncRes = null;
      if (args.sync !== false) {
        syncRes = await syncPull(hub, { timeoutMs: 5000 });
      }
      await Promise.race([app.state.ready, new Promise((r) => setTimeout(r, 5000).unref())]); // Which app this is may still be looked up.
      const connection = { app: app.state.app || 'unknown', agent: hub.defaultAgent, hub_version: HUB_VERSION };
      return makeTextResult({ connection, ...hub.getStatus(), sync_pull: syncRes });
    }
    case 'upsert_project': {
      const out = hub.upsertProject(args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 8000 });
      return makeTextResult({ ok: true, ...out, sync_push: syncRes });
    }
    case 'list_projects': {
      return makeTextResult({ ok: true, device: hub.device, projects: hub.listProjects(args) });
    }
    case 'create_task': {
      const out = hub.createTask(args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 8000 });
      return makeTextResult({ ok: true, ...out, sync_push: syncRes });
    }
    case 'update_task': {
      const out = hub.updateTask(args);
      // Auto-push on step/status checkpoints so sudden mid-run token cutoffs lose minimal progress
      const shouldPush = args.sync !== undefined ? Boolean(args.sync) : Boolean(args.steps || args.status || args.next_action);
      const syncRes = shouldPush ? await syncPush(hub, { timeoutMs: 8000 }) : null;
      return makeTextResult({ ok: true, ...out, sync_push: syncRes });
    }
    case 'handoff_task': {
      // Auto-inspect the linked project's Git working tree to fill branch/commit & warn on uncommitted/unpushed files
      const enrichedArgs = { ...args };
      let gitCheck = null;
      try {
        const pktBefore = hub.buildResumePacket(String(args.task_id || '').trim());
        if (pktBefore?.ok && pktBefore.project?.local_path) {
          gitCheck = await inspectProjectGitState(pktBefore.project.local_path);
          if (gitCheck?.isGitRepo) {
            if (!enrichedArgs.git_branch && gitCheck.branch) enrichedArgs.git_branch = gitCheck.branch;
            if (!enrichedArgs.git_commit && gitCheck.commit) enrichedArgs.git_commit = gitCheck.commit;
            if (!enrichedArgs.git_diff_stat && gitCheck.diffStat) enrichedArgs.git_diff_stat = gitCheck.diffStat;
          }
        }
      } catch {}
      const out = hub.handoffTask(enrichedArgs);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 12000 });
      return makeTextResult({
        ok: true,
        ...out,
        git_check: gitCheck,
        git_sync_warning: gitCheck?.warnings?.length ? gitCheck.warnings.join(' ') : null,
        sync_push: syncRes,
      });
    }
    case 'takeover_task': {
      const packet = await claimTask(hub, args);
      return makeTextResult(packet, !packet.ok);
    }
    case 'list_tasks': {
      return makeTextResult({ ok: true, tasks: hub.listTasks(args) });
    }
    case 'save_memory': {
      const out = hub.saveMemory(args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 8000 });
      return makeTextResult({ ok: true, ...out, sync_push: syncRes });
    }
    case 'search_memory': {
      return makeTextResult({ ok: true, memories: hub.searchMemory(args) });
    }
    case 'log_run': {
      const out = hub.logRun(args);
      return makeTextResult({ ok: true, ...out });
    }
    case 'sync_now': {
      const res = await syncBoth(hub);
      return makeTextResult(res, !res.ok);
    }
    case 'post_message': {
      const out = hub.postMessage(args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 8000 });
      return makeTextResult({ ok: true, ...out, sync_push: syncRes });
    }
    case 'read_messages': {
      const syncRes = args.sync === false ? null : await syncPull(hub, { timeoutMs: 6000 });
      const messages = hub.readMessages(args);
      return makeTextResult({ ok: true, messages, sync_pull: syncRes });
    }
    case 'list_available_agents': {
      const agents = withLastCall(hub, await detectAvailableAgents());
      return makeTextResult({ ok: true, device: hub.device, agents });
    }
    case 'summon_agent': {
      const res = await summonAgent(hub, args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 10000 });
      return makeTextResult({ ...res, sync_push: syncRes }, !res.ok);
    }
    case 'run_discussion': {
      const res = await runDiscussion(hub, args);
      const syncRes = args.sync === false ? null : await syncPush(hub, { timeoutMs: 12000 });
      return makeTextResult({ ...res, sync_push: syncRes }, !res.ok);
    }
    case 'create_job':
      return makeTextResult({ ok: true, job: await createJob(hub, args) });
    case 'plan_jobs':
      return makeTextResult({ ok: true, ...(await planJobs(hub, args)) });
    case 'list_jobs':
      return makeTextResult({ ok: true, jobs: listJobs(hub, args) });
    case 'get_job':
      return makeTextResult({ ok: true, job: getJob(hub, args.job_id) });
    default:
      return makeTextResult(`Unknown tool: ${name}`, true);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  app.hello(params?.clientInfo || params?._meta?.['io.modelcontextprotocol/clientInfo']);
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-hub', version: HUB_VERSION },
      });
    }
    if (method === 'ping') {
      return sendResult(id, {});
    }
    if (method === 'tools/list') {
      app.listed();
      return sendResult(id, { tools: TOOLS });
    }
    if (method === 'tools/call') {
      app.used();
      const result = await handleToolCall(params?.name, params?.arguments || {});
      const notice = oldCodeNotice();
      if (notice && (!toldOldCode || params?.name === 'hub_status')) { result.content.push({ type: 'text', text: notice }); toldOldCode = true; }
      return sendResult(id, result);
    }
    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (err instanceof HubError) return sendResult(id, makeTextResult({ ok: false, code: err.code, error: err.message, ...err.extra }, true));
    return sendError(id, -32000, err.message || String(err));
  }
});

process.on('SIGINT', () => { hub.close(); process.exit(0); });
process.on('SIGTERM', () => { hub.close(); process.exit(0); });
