import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { clientRows, identify, silentPrograms } from '../src/clients.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { apply, MCP_SCRIPT, places, settingsFiles } from '../src/setup.mjs';
import { withLastCall } from '../src/summon.mjs';
import { homeEnv, removeDir, tempDir, waitFor } from './helpers/util.mjs';

const prog = (p, product = '') => ({ name: path.win32.basename(p), path: p, product });

test('an app is only named when that is certain', () => {
  const cli = prog('C:\\Users\\x\\WinGet\\codex.exe'); const app = prog('C:\\Program Files\\WindowsApps\\OpenAI.Codex_26_x64\\app\\resources\\codex.exe');
  const is = (name, programs, client, maybe = []) => assert.deepEqual(identify(name, programs), { client, maybe }, `${name} ${JSON.stringify(programs)}`);
  is('codex-mcp-client', [cli], 'codex-cli');
  is('codex-mcp-client', [app, prog('C:\\x\\ChatGPT.exe')], 'codex-app');
  is('codex-mcp-client', [cli, app], 'codex-cli'); // The app started the command line program.
  is('codex-mcp-client', [], '', ['codex-cli', 'codex-app']);
  is('codex-mcp-client', [prog('C:\\Users\\x\\.vscode\\extensions\\openai\\codex.exe')], '', ['codex-cli', 'codex-app']);
  is('cursor-vscode', [prog('C:\\cursor\\Cursor.exe', 'Grok Build')], 'grok-app');
  is('cursor-vscode', [prog('C:\\cursor\\Cursor.exe', 'Cursor')], 'cursor');
  is('cursor-vscode', [prog('C:\\cursor\\Cursor.exe')], '', ['grok-cli', 'grok-app', 'cursor']);
  const [node, grokExe] = [prog('C:\\Users\\x\\.grok\\runtime\\a5\\node\\bin\\node.exe'), prog('C:\\Users\\x\\.grok\\bin\\grok.exe')];
  is('Cursor', [node, grokExe, prog('C:\\x\\powershell.exe')], 'grok-cli'); // Measured with Grok CLI 2.0.25.
  is('Cursor', [node, grokExe, prog('C:\\cursor\\Cursor.exe', 'Grok Build')], 'grok-cli'); // In the terminal of the desktop app.
  is('Cursor', [node, prog('C:\\Users\\x\\.grok\\bin\\agent-host.exe'), prog('C:\\cursor\\Cursor.exe', 'Grok Build')], 'grok-app');
  is('Cursor', [node], '', ['grok-cli', 'grok-app', 'cursor']);
  is('grok-shell', [prog('C:\\x\\grok.exe')], 'grok-cli');
  is('grok-shell', [], '', ['grok-cli', 'grok-app']);
  is('grok-build', [prog('C:\\cursor\\Cursor.exe', 'Grok Build')], 'grok-app');
  is('grok-shell-probe', [], 'check');
  is('agent-hub-check', [], 'check');
  is('antigravity-client', [prog('C:\\agy\\agy.exe')], 'agy');
  is('antigravity-client', [prog('C:\\a\\language_server.exe')], 'antigravity');
  is('claude-code', [], 'claude-code');
  is('something-new', [cli], '');
  is('', [], '');
});

async function lab(fn) {
  const home = tempDir();
  const env = homeEnv(home);
  for (const d of ['.codex', '.grok', '.cursor']) fs.mkdirSync(path.join(home, d));
  fs.writeFileSync(path.join(home, '.claude.json'), '{}');
  const at = { ...places(env), codexApp: 'x', cursorExe: 'x', cursorProduct: 'Grok Build' };
  const hub = new AgentHubDB({ homeDir: path.join(home, 'hub'), dbPath: path.join(home, 'hub', 'hub.db'), agentName: 'web-dashboard' });
  for (const f of settingsFiles(at)) if (['codex', 'grok', 'cursor', 'claude-code'].includes(f.id)) apply(hub.homeDir, f, { at });
  await new Promise((r) => setTimeout(r, 5)); // The apps below start after the setup.
  const kids = [];
  const open = async (name, agent = 'grok') => {
    const child = spawn(process.execPath, [MCP_SCRIPT], { env: { ...process.env, ...env, AGENT_HUB_HOME: hub.homeDir, AGENT_HUB_DB_PATH: hub.dbPath, AGENT_HUB_AGENT: agent }, stdio: ['pipe', 'pipe', 'ignore'] });
    kids.push(child);
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const ask = async (method, params = {}) => { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })}\n`); return JSON.parse((await lines.next()).value).result; };
    await ask('initialize', { clientInfo: { name, version: '9.9' } });
    return { child, list: () => ask('tools/list'), call: (tool, args = {}) => ask('tools/call', { name: tool, arguments: args }) };
  };
  const rows = async (extra = {}) => { const r = await clientRows(hub, { at, silent: [], find: async () => 'found', ...extra }); return { ...r, of: Object.fromEntries(r.clients.map((c) => [c.id, c])) }; };
  try { await fn({ home, at, hub, open, rows }); } finally {
    await Promise.all(kids.map((c) => new Promise((r) => { if (c.exitCode !== null || c.signalCode) return r(); c.once('exit', r); c.kill(); })));
    hub.close(); removeDir(home);
  }
}

test('one app that connects does not make another app look connected', () => lab(async ({ hub, rows, open }) => {
  let r = await rows();
  for (const id of ['codex-cli', 'codex-app', 'grok-cli', 'grok-app', 'claude-code']) assert.equal(r.of[id].state, 'never', `${id}: a program and right settings are not a connection`);
  const grok = await open('Cursor');
  await waitFor(() => hub.db.prepare("SELECT 1 FROM client_sessions WHERE host != ''").get(), { timeoutMs: 15000, label: 'the programs above it to be looked up' });
  hub.db.prepare("UPDATE client_sessions SET client = 'grok-cli', maybe = ''").run(); // What the hub finds out from the program that started it.
  await waitFor(async () => (await rows()).of['grok-cli'].state === 'starting', { label: 'the app to be recognised; saying hello is not enough to be connected' });
  await grok.list();
  r = await rows();
  assert.deepEqual([r.of['grok-cli'].state, r.of['grok-app'].state, r.of.cursor.state], ['connected', 'never', 'not_found']);
  const status = JSON.parse((await grok.call('hub_status', { sync: false })).content[0].text);
  assert.deepEqual([status.connection.app, status.connection.agent], ['unknown', 'grok'], 'the app is not guessed from its name');
  assert.match((await rows()).of['grok-cli'].detail, /used them/);

  const both = await open('cursor-vscode'); await both.list();
  await waitFor(async () => (await rows()).unknown.length === 1, { label: 'the unclear app to be listed' });
  r = await rows();
  assert.deepEqual([r.of['grok-app'].state, r.of.cursor.state], ['never', 'not_found']);
  assert.deepEqual(r.unknown[0].maybe, ['Grok CLI', 'Grok Build desktop', 'Cursor']);

  const probe = await open('grok-shell-probe'); await probe.list();
  assert.equal((await rows()).unknown.length, 1, "Grok's own test is not an app");
}));

test('a crashed app is not shown as connected when Windows gives its number to another program', () => lab(async ({ hub, rows }) => {
  const at = (s) => new Date(Date.now() - s * 1000).toISOString();
  const add = (id, started, extra = {}) => hub.db.prepare("INSERT INTO client_sessions (id, pid, agent, client, client_name, hub_version, started_at, seen_at, listed_at) VALUES (?, ?, 'claude-code', 'claude-code', 'claude-code', ?, ?, ?, ?)").run(id, process.pid, extra.version, started, extra.seen || started, started);
  const version = (await rows()).version;
  await new Promise((r) => setTimeout(r, 1100)); // Newer than the setup.
  const setup = at(0.5);
  add('con_1', setup, { version });
  const scan = (row) => ({ at: Date.now() + 5000, all: new Map([[1, { cmd: '' }], ...(row ? [[process.pid, { cmd: 'mcp_server.mjs', ...row }]] : [])]) });
  const state = async (s) => (await rows({ scan: s })).of['claude-code'].state;
  assert.equal(await state(null), 'connected');
  assert.equal(await state(scan({ at: at(60) })), 'connected');
  assert.equal(await state(scan(null)), 'closed', 'no hub program runs at all');
  assert.equal(await state(scan({ cmd: '' })), 'closed', 'the number belongs to a program that is not the hub');
  assert.equal(await state(scan({ cmd: '?' })), 'connected', 'Windows does not say what it is, so its sign of life counts');
  assert.equal(await state({ at: Date.now(), all: new Map() }), 'connected', 'the list could not be read');
  assert.equal(await state(scan({ at: new Date(Date.now() + 4000).toISOString() })), 'closed', 'or to a hub program that started later');
  hub.db.prepare('UPDATE client_sessions SET seen_at = ?').run(at(3600));
  assert.equal(await state(scan({ at: at(60) })), 'connected', 'after the PC slept the program is still there');
}));

test('an app that uses the tools without asking for the list counts as connected', () => lab(async ({ rows, open }) => {
  const claude = await open('claude-code', 'claude-code');
  await claude.call('hub_status', { sync: false });
  assert.equal((await rows()).of['claude-code'].state, 'connected');
}));

test('a closed app is not a failed app, and it is remembered with its version', () => lab(async ({ hub, rows, open }) => {
  const claude = await open('claude-code', 'claude-code'); await claude.list();
  assert.equal((await rows()).of['claude-code'].state, 'connected');
  claude.child.stdin.end(); claude.child.kill();
  await waitFor(async () => (await rows()).of['claude-code'].state === 'closed', { label: 'the app to be closed' });
  const row = (await rows()).of['claude-code'];
  assert.equal(row.app_version, '9.9'); assert.ok(row.last_seen);
  hub.db.prepare("UPDATE client_sessions SET hub_version = '1.0.0'").run();
  assert.match((await rows()).of['claude-code'].next, /Open Claude Code to connect with/);
}));

test('old code, changed settings and programs that cannot report themselves all ask for a restart', () => lab(async ({ hub, at, rows, open }) => {
  const claude = await open('claude-code', 'claude-code'); await claude.list();
  hub.db.prepare("UPDATE client_sessions SET hub_version = '1.9.0'").run();
  let row = (await rows()).of['claude-code'];
  assert.equal(row.state, 'restart'); assert.match(row.detail, /1\.9\.0/); assert.match(row.next, /open it again/);
  hub.db.prepare('UPDATE client_sessions SET hub_version = ?, started_at = ?').run((await rows()).version, '2020-01-01T00:00:00.000Z');
  row = (await rows()).of['claude-code'];
  assert.equal(row.state, 'restart'); assert.match(row.detail, /settings changed/);

  const table = new Map([
    [process.pid, { pid: process.pid, ppid: 2, at: '2', name: 'node.exe', path: 'C:\\node.exe', cmd: `node "${MCP_SCRIPT}"` }],
    [2, { pid: 2, ppid: 3, at: '1', name: 'codex.exe', path: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\codex.exe', cmd: '' }],
    [process.ppid, { pid: process.ppid, ppid: 0, at: '1', name: 'node.exe', path: 'C:\\node.exe', cmd: 'node "C:\\other\\src\\mcp_server.mjs"' }],
  ]);
  const silent = await silentPrograms(hub, { table });
  assert.deepEqual(silent.map((s) => [s.pid, s.client]), [[process.pid, 'codex-app']], 'another copy of the hub is not ours');
  const r = await rows({ silent });
  assert.equal(r.of['codex-app'].state, 'restart'); assert.match(r.of['codex-app'].detail, /older version/);
  assert.equal(r.of['codex-cli'].state, 'never');
  assert.ok(at);
}));

test('a broken settings file, a failed test and a missing program each say what to do', () => lab(async ({ home, rows }) => {
  fs.writeFileSync(path.join(home, '.grok', 'config.toml'), 'a = [');
  let r = await rows({ checks: new Map([['codex', { ok: false, message: 'It stopped.' }]]) });
  assert.equal(r.of['grok-cli'].state, 'broken'); assert.match(r.of['grok-cli'].detail, /left alone/); assert.equal(r.of['grok-cli'].setup, '');
  assert.equal(r.of['codex-cli'].state, 'broken'); assert.match(r.of['codex-cli'].detail, /It stopped/);
  assert.equal(r.of['grok-app'].state, 'never');
  assert.ok(r.clients.every((c) => c.path.startsWith('~/')), 'no user name in the paths');
  r = await rows({ find: async () => '' });
  assert.equal(r.of['codex-cli'].state, 'not_found');
}));

test('signed in is only known from a real call', () => lab(async ({ hub, rows }) => {
  assert.equal((await rows()).of['grok-cli'].last_call, null);
  const add = (id, status, reason, at) => hub.db.prepare("INSERT INTO agent_runs (id, kind, target, status, reason, created_at, heartbeat_at, finished_at) VALUES (?, 'summon', 'grok', ?, ?, ?, ?, ?)").run(id, status, reason, at, at, at);
  add('run_1', 'done', '', '2026-01-01T00:00:00.000Z');
  assert.equal((await rows()).of['grok-cli'].last_call.signed_in, true);
  add('run_2', 'failed', 'not_signed_in', '2026-01-02T00:00:00.000Z');
  assert.equal((await rows()).of['grok-cli'].last_call.signed_in, false);
  add('run_3', 'failed', 'crashed', '2026-01-03T00:00:00.000Z');
  assert.equal((await rows()).of['grok-cli'].last_call.signed_in, null);
  const a = withLastCall(hub, { grok: { available: true }, codex: { available: true } });
  assert.deepEqual([a.grok.last_call.ok, a.codex.last_call], [false, null]);
}));
