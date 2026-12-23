import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentHubDB } from '../src/db.mjs';
import { freePort, makeFakeCli, removeDir, ROOT, srcUrl, tempDir, waitFor } from './helpers/util.mjs';

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const healthy = (port) => fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
const post = (port, url, body) => fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

function lastRun(home) {
  const hub = new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db') });
  try { return hub.db.prepare('SELECT status FROM agent_runs ORDER BY created_at DESC LIMIT 1').get()?.status; } finally { hub.close(); }
}

// Starts a call that never answers, and returns the process id of the agent.
async function startEndlessCall(port, pidFile) {
  await post(port, '/api/summon', { target: 'claude', prompt: 'p', background: true, sync: false });
  return Number(await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), { label: 'the agent to start' }));
}

function setUp() {
  const home = tempDir();
  const pidFile = path.join(home, 'claude.pid');
  const claude = makeFakeCli(home, 'claude', `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const env = { ...process.env, AGENT_HUB_HOME: home, AGENT_HUB_DB_PATH: path.join(home, 'hub.db'), AGENT_HUB_DEVICE_ID: 'tray-test', AGENT_HUB_BIN_CLAUDE: claude };
  return { home, pidFile, env };
}

test('the server cancels running calls and exits when the program that started it goes away', async () => {
  const { home, pidFile, env } = setUp();
  const port = await freePort();
  const server = spawn(process.execPath, [path.join(ROOT, 'src', 'http_server.mjs')], { env: { ...env, AGENT_HUB_PORT: String(port), AGENT_HUB_STOP_WITH_PARENT: '1' }, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = new Promise((r) => server.once('exit', r));
  try {
    await waitFor(() => healthy(port), { label: 'server' });
    const agent = await startEndlessCall(port, pidFile);
    server.stdin.end();
    assert.equal(await exited, 0);
    assert.equal(lastRun(home), 'cancelled');
    await waitFor(() => !alive(agent), { label: 'the agent to stop' });
  } finally { server.kill(); removeDir(home); }
});

const CSC = path.join(process.env.WINDIR || '', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');

test('the tray program starts one hub, and quitting stops everything', { skip: !fs.existsSync(CSC) && 'needs Windows' }, async () => {
  const { home, pidFile, env } = setUp();
  const port = await freePort();
  const folder = path.join(home, 'hub folder');
  fs.mkdirSync(path.join(folder, 'tray'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'src'));
  fs.writeFileSync(path.join(folder, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(folder, 'src', 'http_server.mjs'), `await import(${JSON.stringify(srcUrl('http_server.mjs'))});`);
  const exe = path.join(folder, 'tray', 'AgentHubTray.exe');
  execFileSync(CSC, ['/nologo', '/target:winexe', `/out:${exe}`, '/r:System.Drawing.dll', '/r:System.Windows.Forms.dll', path.join(ROOT, 'tray', 'AgentHubTray.cs')], { windowsHide: true });
  const run = (...args) => {
    const child = spawn(exe, args, { env: { ...env, AGENT_HUB_PORT: String(port) }, stdio: 'ignore' });
    return { child, done: new Promise((r) => child.once('exit', r)) };
  };
  assert.equal(await run('--quit').done, 1, 'nothing to quit yet');
  const tray = run('--no-browser');
  try {
    await waitFor(() => healthy(port), { label: 'hub', timeoutMs: 20000 });
    assert.equal(await run('--no-browser').done, 0, 'a second copy closes itself');
    const agent = await startEndlessCall(port, pidFile);
    assert.equal(await run('--quit').done, 0);
    assert.equal(await tray.done, 0);
    assert.equal(await healthy(port), false);
    assert.equal(lastRun(home), 'cancelled');
    await waitFor(() => !alive(agent), { label: 'the agent to stop' });
    const log = fs.readFileSync(path.join(home, 'logs', 'dashboard.log'), 'utf8');
    assert.match(log, /--- starting[\s\S]*running at http[\s\S]*--- stopped/);
  } finally { tray.child.kill(); removeDir(home); }
});
