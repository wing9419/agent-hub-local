import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HUB_HOME, nowIso } from './db.mjs';

export function getSyncConfigPath(homeDir = HUB_HOME) {
  return path.join(homeDir, 'sync.json');
}

export function loadSyncConfig(homeDir = HUB_HOME) {
  const cfgPath = getSyncConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) {
    return { enabled: false, mode: 'git', repoUrl: '', branch: 'main', localRepoDir: path.join(homeDir, 'sync-repo') };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return {
      enabled: Boolean(parsed.enabled),
      mode: parsed.mode || 'git',
      repoUrl: String(parsed.repoUrl || '').trim(),
      branch: String(parsed.branch || 'main').trim(),
      localRepoDir: parsed.localRepoDir ? path.resolve(parsed.localRepoDir) : path.join(homeDir, 'sync-repo'),
    };
  } catch {
    return { enabled: false, mode: 'git', repoUrl: '', branch: 'main', localRepoDir: path.join(homeDir, 'sync-repo') };
  }
}

export function saveSyncConfig(cfg, homeDir = HUB_HOME) {
  fs.mkdirSync(homeDir, { recursive: true });
  const cfgPath = getSyncConfigPath(homeDir);
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  return cfgPath;
}

function runGit(args, cwd, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, // Fail instead of waiting for a password nobody can type.
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = err.killed ? `timed out after ${Math.round(timeoutMs / 1000)} seconds` : String(stderr || stdout || err.message || 'git error').trim();
          reject(new Error(`git ${args[0]} failed: ${msg.slice(0, 400)}`));
        } else {
          resolve({ stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
        }
      }
    );
  });
}

export async function inspectProjectGitState(localPath, timeoutMs = 4000) {
  if (!localPath || !fs.existsSync(localPath)) {
    return { isGitRepo: false, reason: 'Local path does not exist on this device.' };
  }
  if (!fs.existsSync(path.join(localPath, '.git'))) {
    try {
      await runGit(['rev-parse', '--is-inside-work-tree'], localPath, timeoutMs);
    } catch {
      return { isGitRepo: false, reason: 'Not a Git repository.' };
    }
  }
  try {
    const branch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], localPath, timeoutMs)).stdout;
    let commit = '';
    try { commit = (await runGit(['rev-parse', '--short', 'HEAD'], localPath, timeoutMs)).stdout; } catch {}
    const statusOut = (await runGit(['status', '--porcelain'], localPath, timeoutMs)).stdout;
    const uncommittedFiles = statusOut
      ? statusOut.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 40)
      : [];
    let diffStat = '';
    try { diffStat = (await runGit(['diff', '--stat'], localPath, timeoutMs)).stdout; } catch {}
    let aheadCount = 0;
    let hasUpstream = false;
    try {
      const aheadRaw = (await runGit(['rev-list', '--count', '@{u}..HEAD'], localPath, timeoutMs)).stdout;
      aheadCount = parseInt(aheadRaw, 10) || 0;
      hasUpstream = true;
    } catch {}

    const warnings = [];
    if (uncommittedFiles.length > 0) {
      warnings.push(`${uncommittedFiles.length} uncommitted file change(s) in ${localPath} (added/modified/deleted files are NOT on GitHub yet).`);
    }
    if (hasUpstream && aheadCount > 0) {
      warnings.push(`${aheadCount} local commit(s) on branch "${branch}" have NOT been pushed to origin yet.`);
    } else if (!hasUpstream && commit) {
      warnings.push(`Branch "${branch}" has no upstream tracking remote yet — push to GitHub before switching devices.`);
    }

    return {
      isGitRepo: true,
      branch,
      commit,
      uncommittedFiles,
      uncommittedCount: uncommittedFiles.length,
      aheadCount,
      hasUpstream,
      diffStat: diffStat.slice(0, 1000),
      warnings,
      cleanAndPushed: warnings.length === 0,
    };
  } catch (err) {
    return { isGitRepo: false, reason: err.message };
  }
}

async function ensureSyncRepo(cfg) {
  const dir = cfg.localRepoDir;
  if (fs.existsSync(path.join(dir, '.git'))) {
    return dir;
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (!cfg.repoUrl) {
    throw new Error('sync.json is missing repoUrl.');
  }
  await runGit(['clone', '--branch', cfg.branch, cfg.repoUrl, dir], path.dirname(dir), 30000).catch(async () => {
    await runGit(['clone', cfg.repoUrl, dir], path.dirname(dir), 30000);
  });
  return dir;
}

function readAllDeviceJsonl(repoDir) {
  const devicesRoot = path.join(repoDir, 'devices');
  if (!fs.existsSync(devicesRoot)) return [];
  const all = [];
  for (const entry of fs.readdirSync(devicesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const stateFile = path.join(devicesRoot, entry.name, 'state.jsonl');
    if (!fs.existsSync(stateFile)) continue;
    const raw = fs.readFileSync(stateFile, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && parsed.table && parsed.row) all.push(parsed);
      } catch {}
    }
  }
  return all;
}

const LOCK_TTL_MS = 60000;
const GIT_IDENTITY = ['-c', 'user.name=agent-hub', '-c', 'user.email=agent-hub@local'];

// Several hub processes share one sync folder. Only one may use it at a time.
async function withSyncLock(hubDb, waitMs, action, fn) {
  const token = crypto.randomUUID();
  const giveUpAt = Date.now() + waitMs;
  while (!hubDb.tryLock('sync', token, LOCK_TTL_MS)) {
    if (Date.now() >= giveUpAt) {
      return { ok: false, busy: true, action, error: 'Another sync is still running. Your change is saved on this PC and goes out with the next sync.' };
    }
    await new Promise((r) => setTimeout(r, 100 + Math.random() * 100));
  }
  const renew = setInterval(() => { try { hubDb.tryLock('sync', token, LOCK_TTL_MS); } catch {} }, LOCK_TTL_MS / 4);
  renew.unref();
  try {
    return await fn();
  } finally {
    clearInterval(renew);
    try { hubDb.unlock('sync', token); } catch {}
  }
}

export async function syncPull(hubDb, { timeoutMs = 12000 } = {}) {
  const cfg = loadSyncConfig(hubDb.homeDir);
  if (!cfg.enabled || !cfg.repoUrl) {
    return { ok: true, skipped: true, reason: 'Sync not enabled (local-only mode).' };
  }
  return withSyncLock(hubDb, timeoutMs, 'pull', () => pullLocked(hubDb, cfg, timeoutMs));
}

// Brings the local copy level with GitHub. Returns false if GitHub has nothing yet.
// Every file in it is written from the database, so if the two cannot be combined, GitHub's copy is used and ours is written again.
async function bringIn(repoDir, cfg, timeoutMs) {
  try {
    await runGit(['fetch', 'origin', cfg.branch], repoDir, timeoutMs);
  } catch (err) {
    if (/couldn't find remote ref|no such ref/i.test(err.message)) return false;
    throw err;
  }
  try {
    const { stdout: missing } = await runGit(['rev-list', '--count', 'HEAD..FETCH_HEAD'], repoDir, timeoutMs); // Fails in a new, empty copy.
    if (Number(missing) === 0) return true;
    await runGit([...GIT_IDENTITY, 'rebase', '--autostash', 'FETCH_HEAD'], repoDir, timeoutMs);
  } catch (err) {
    // A busy or slow Git is not a reason to throw anything away. The next sync tries again.
    if (/index\.lock|unable to create|permission denied|timed out|ETIMEDOUT/i.test(err.message)) throw err;
    try { await runGit(['rebase', '--abort'], repoDir, timeoutMs); } catch {}
    await runGit(['reset', '--hard', 'FETCH_HEAD'], repoDir, timeoutMs);
  }
  return true;
}

async function pullLocked(hubDb, cfg, timeoutMs) {
  try {
    const repoDir = await ensureSyncRepo(cfg);
    await bringIn(repoDir, cfg, timeoutMs);
    const merged = hubDb.mergeIncomingRecords(readAllDeviceJsonl(repoDir));
    const ts = nowIso();
    hubDb.setSyncMeta('last_sync_at', ts);
    hubDb.setSyncMeta('last_sync_status', `pull ok (+${merged.applied} applied, ${merged.skipped} unchanged)`);
    return { ok: true, action: 'pull', ...merged, syncedAt: ts };
  } catch (err) {
    hubDb.setSyncMeta('last_sync_status', `pull error: ${err.message.slice(0, 160)}`);
    return { ok: false, action: 'pull', error: err.message };
  }
}

export async function syncPush(hubDb, { timeoutMs = 15000 } = {}) {
  const cfg = loadSyncConfig(hubDb.homeDir);
  if (!cfg.enabled || !cfg.repoUrl) {
    return { ok: true, skipped: true, reason: 'Sync not enabled (local-only mode).' };
  }
  return withSyncLock(hubDb, timeoutMs, 'push', () => pushLocked(hubDb, cfg, timeoutMs));
}

function writeIfChanged(file, text, ignore = null) {
  const plain = (t) => { const lf = t.replace(/\r\n/g, '\n'); return ignore ? lf.replace(ignore, '') : lf; };
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch {}
  if (old !== null && plain(old) === plain(text)) return;
  fs.writeFileSync(file, text, 'utf8');
}

// The times these files were written do not count as a change. Otherwise every sync would add a commit with nothing in it.
function writeSyncFiles(hubDb, repoDir, records) {
  const devDir = path.join(repoDir, 'devices', hubDb.device.deviceId);
  fs.mkdirSync(devDir, { recursive: true });
  writeIfChanged(path.join(devDir, 'state.jsonl'), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  writeIfChanged(path.join(devDir, 'device.json'), JSON.stringify({ ...hubDb.device, recordCount: records.length, lastPushAt: nowIso() }, null, 2), /"lastPushAt": "[^"]*"/);
  writeIfChanged(path.join(repoDir, 'HANDOFF.md'), hubDb.renderMarkdownReport(), /Last updated `[^`]*`/); // For reading directly on GitHub.
}

const PUSH_ATTEMPTS = 4;

async function pushLocked(hubDb, cfg, timeoutMs) {
  try {
    const repoDir = await ensureSyncRepo(cfg);
    let records = [];
    let pushed = false;
    for (let attempt = 1; ; attempt += 1) {
      // Changes from other devices are always read before ours are sent, so a claim made elsewhere is never missed.
      const remoteHasData = await bringIn(repoDir, cfg, timeoutMs);
      if (remoteHasData) hubDb.mergeIncomingRecords(readAllDeviceJsonl(repoDir));
      records = hubDb.exportRowsForDevice(hubDb.device.deviceId);
      writeSyncFiles(hubDb, repoDir, records);
      await runGit(['add', `devices/${hubDb.device.deviceId}`, 'HANDOFF.md'], repoDir, timeoutMs);
      if ((await runGit(['diff', '--cached', '--name-only'], repoDir, timeoutMs)).stdout) {
        await runGit([...GIT_IDENTITY, 'commit', '-m', `sync(${hubDb.device.deviceId}): ${nowIso()}`], repoDir, timeoutMs);
      }
      const unsent = !remoteHasData || Number((await runGit(['rev-list', '--count', 'FETCH_HEAD..HEAD'], repoDir, timeoutMs)).stdout) > 0;
      if (!unsent) break;
      try {
        await runGit(['push', '-u', 'origin', `HEAD:${cfg.branch}`], repoDir, timeoutMs);
        pushed = true;
        break;
      } catch (err) {
        // Another device sent something in the meantime. Read it first, then try again.
        if (attempt >= PUSH_ATTEMPTS || !/rejected|fetch first|non-fast-forward|cannot lock ref/i.test(err.message)) throw err;
      }
    }
    hubDb.markPushed(records);

    const ts = nowIso();
    hubDb.setSyncMeta('last_sync_at', ts);
    hubDb.setSyncMeta('last_sync_status', pushed ? `push ok (${records.length} records + HANDOFF.md)` : 'up to date');
    return { ok: true, action: 'push', committed: pushed, recordCount: records.length, handoffMdGenerated: true, syncedAt: ts };
  } catch (err) {
    hubDb.setSyncMeta('last_sync_status', `push error: ${err.message.slice(0, 160)}`);
    return { ok: false, action: 'push', error: err.message };
  }
}

// Claims a task and says how sure the claim is. The hub must work offline, so an unconfirmed claim is allowed but is never presented as certain.
export async function claimTask(hubDb, args = {}, { timeoutMs = 8000 } = {}) {
  const cfg = loadSyncConfig(hubDb.homeDir);
  const shared = Boolean(cfg.enabled && cfg.repoUrl);
  const useSync = shared && args.sync !== false;
  const pull = useSync ? await syncPull(hubDb, { timeoutMs }) : null;
  const packet = hubDb.takeoverTask(args);
  if (!packet.ok) return { ...packet, sync_pull: pull, sync_push: null };

  const push = useSync ? await syncPush(hubDb, { timeoutMs }) : null;
  const now = hubDb.buildResumePacket(packet.task.id);
  // Compared with who asked, never with what was read back, because someone else may have forced a takeover in between.
  const agent = String(args.agent || hubDb.defaultAgent);
  const mine = (t) => t?.status === 'in_progress' && t.owner_agent === agent && t.owner_device === hubDb.device.deviceId;
  if (!mine(now.task)) {
    return {
      ok: false, code: 'claim_lost', task: now.task || null, sync_pull: pull, sync_push: push,
      error: `${now.task?.owner_agent || 'Another agent'}${now.task?.owner_device ? ` on ${now.task.owner_device}` : ''} claimed "${packet.task.title}" first. Do not work on it.`,
    };
  }
  const confirmed = !shared || Boolean(pull?.ok && push?.ok);
  const why = args.sync === false ? 'Sync was turned off for this call.' : `Sync did not finish: ${String(pull?.ok ? push?.error : pull?.error || '').slice(0, 200)}`;
  const claim = confirmed
    ? { state: 'confirmed', note: shared ? 'The other devices will see this claim.' : 'Sync is not set up, so this claim covers this PC only.' }
    : { state: 'provisional', note: `${why} An agent on another device may have claimed this task too. Sync again before you push code or publish anything.` };
  return { ...packet, task: now.task, claim, sync_pull: pull, sync_push: push };
}

export async function syncBoth(hubDb) {
  const pullRes = await syncPull(hubDb);
  const pushRes = await syncPush(hubDb);
  return {
    ok: Boolean(pullRes.ok && pushRes.ok),
    pull: pullRes,
    push: pushRes,
  };
}
