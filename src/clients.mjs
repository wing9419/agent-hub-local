import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { HubError, newId, nowIso } from './db.mjs';
import { changes, inspect, lastChange, MCP_SCRIPT, places, preview, productOf, settingsFiles } from './setup.mjs';
import { findOnPath } from './summon.mjs';
import { alive, BEAT_MS, installedVersion, startedVersion } from './windows.mjs';

// What the hub knows about the apps that use it. Only an app's own connection counts as proof that the app works:
// a program on disk, a settings entry or a test that the hub starts itself proves less, and is shown as less.
export const CLIENTS = [
  { id: 'codex-cli', name: 'Codex CLI', file: 'codex', agent: 'codex', bin: 'codex' },
  { id: 'codex-app', name: 'Codex app', file: 'codex', agent: 'codex', found: (at) => at.codexApp },
  { id: 'claude-code', name: 'Claude Code', file: 'claude-code', agent: 'claude-code', bin: 'claude' },
  { id: 'claude-desktop', name: 'Claude Desktop chats', file: 'claude-desktop', agent: 'claude-desktop', found: (at) => at.claudeDir },
  { id: 'antigravity', name: 'Antigravity', file: 'antigravity', agent: 'antigravity', found: (at) => at.antigravityExe },
  { id: 'agy', name: 'Antigravity CLI (agy)', file: 'antigravity', agent: 'antigravity', bin: 'agy' },
  { id: 'grok-cli', name: 'Grok CLI', file: 'grok', agent: 'grok', bin: 'grok' },
  { id: 'grok-app', name: 'Grok Build desktop', file: 'cursor', agent: 'grok', found: (at) => /grok/i.test(at.cursorProduct), hint: 'Cloud chats cannot reach this PC. Choose This PC when you start the chat.' },
  { id: 'cursor', name: 'Cursor', file: 'cursor', agent: 'cursor', found: (at) => at.cursorExe && !/grok/i.test(at.cursorProduct) },
  { id: 'gemini-cli', name: 'Gemini CLI', file: 'gemini', agent: 'gemini-cli', bin: 'gemini' },
];
const byId = (id) => CLIENTS.find((c) => c.id === id);
const PROBE = 'agent-hub-check';

const isGrokCli = (p) => /[\\/]\.grok[\\/]bin[\\/](?!agent-host)[^\\/]+$/i.test(p.path || '') || /^grok(\.exe)?$/i.test(p.name || '');

// name: what the app calls itself when it connects. programs: the program that started the hub, then the one that started that, and so on.
// If this does not say for sure which app it is, the apps it could be are given instead of a guess.
export function identify(name, programs = []) {
  const n = String(name || '').toLowerCase();
  const first = programs[0] || {};
  const exe = path.win32.basename(first.path || first.name || '').toLowerCase().replace(/\.exe$/, '');
  const sure = (client) => ({ client, maybe: [] });
  const unsure = (...maybe) => ({ client: '', maybe });
  if (n === PROBE || /(^|[-_])(probe|doctor|inspector)$/.test(n)) return sure('check'); // A test of the settings, not the app in use.
  if (n === 'codex-mcp-client') {
    if (exe !== 'codex' || !first.path || /[\\/]extensions[\\/]/i.test(first.path)) return unsure('codex-cli', 'codex-app');
    return sure(/[\\/](WindowsApps[\\/]OpenAI\.Codex_|Codex\.app[\\/])/i.test(first.path) ? 'codex-app' : 'codex-cli');
  }
  if (n === 'claude-code') return sure('claude-code');
  if (n === 'claude-ai') return sure('claude-desktop');
  if (n.startsWith('cursor') || n.startsWith('grok')) { // The Grok CLI calls itself "Cursor" too (seen with 2.0.25), so only the program that started it tells them apart.
    const by = programs.find((p) => isGrokCli(p) || /^cursor(\.exe)?$/i.test(p.name || ''));
    if (by && isGrokCli(by)) return sure('grok-cli');
    if (/grok/i.test(by?.product || '')) return sure('grok-app');
    if (by?.product === 'Cursor' && n.startsWith('cursor')) return sure('cursor');
    return unsure('grok-cli', 'grok-app', ...(n.startsWith('cursor') ? ['cursor'] : []));
  }
  if (n.startsWith('antigravity')) return exe === 'agy' ? sure('agy') : ['language_server', 'antigravity'].includes(exe) ? sure('antigravity') : unsure('antigravity', 'agy');
  if (n.startsWith('gemini-cli')) return sure('gemini-cli');
  return unsure();
}

const run = (file, args) => new Promise((resolve) => execFile(file, args, { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, out) => resolve(err ? '' : String(out))));

// Every program that runs now. Only used here: nothing of it is saved except the name of the app that started the hub.
async function programTable() {
  const table = new Map();
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | ForEach-Object { $c = if ($_.CommandLine -match 'mcp_server\\.mjs') { $_.CommandLine } elseif ($null -eq $_.CommandLine) { '?' } else { '' }; $d = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }; \"$($_.ProcessId)`t$($_.ParentProcessId)`t$d`t$($_.Name)`t$($_.ExecutablePath)`t$c\" }"]);
    for (const l of out.split(/\r?\n/)) { const [pid, ppid, at, name, exe, cmd] = l.split('\t'); if (pid) table.set(Number(pid), { pid: Number(pid), ppid: Number(ppid), at, name, path: exe || '', cmd: cmd || '' }); }
  } else {
    for (const l of (await run('ps', ['-axww', '-o', 'pid=,ppid=,comm='])).split('\n')) { const m = l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/); if (m) table.set(Number(m[1]), { pid: Number(m[1]), ppid: Number(m[2]), at: '', name: path.basename(m[3]), path: m[3].startsWith('/') ? m[3] : '', cmd: '' }); }
    for (const l of (await run('ps', ['-axww', '-o', 'pid=,args='])).split('\n')) { const m = l.match(/^\s*(\d+)\s+(.*mcp_server\.mjs.*)$/); if (m && table.has(Number(m[1]))) table.get(Number(m[1])).cmd = m[2]; }
  }
  return table;
}
function parents(table, pid) {
  const list = [];
  let row = table.get(pid);
  for (let i = 0; row && i < 4; i += 1) {
    const up = table.get(row.ppid);
    if (!up || (up.at && row.at && up.at > row.at)) break; // The parent is gone and its number was given to a newer program.
    list.push({ name: up.name, path: up.path, product: /^cursor(\.exe)?$/i.test(up.name) && up.path ? productOf(up.path) : '' });
    row = up;
  }
  return list;
}

// Runs in the hub program that an app started. Writes down which app that is, when it was last there and whether it loaded the tools.
export function trackClient(hub, { lookup = async () => parents(await programTable(), process.pid) } = {}) {
  const id = newId('con');
  const db = hub.db;
  const set = (sql, ...v) => { try { db.prepare(`UPDATE client_sessions SET ${sql} WHERE id = ?`).run(...v, id); } catch {} };
  try {
    db.prepare("DELETE FROM client_sessions WHERE seen_at < ? AND id NOT IN (SELECT id FROM client_sessions s WHERE seen_at = (SELECT MAX(seen_at) FROM client_sessions WHERE client = s.client))").run(new Date(Date.now() - 30 * 86400000).toISOString());
    db.prepare('INSERT INTO client_sessions (id, pid, agent, hub_version, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, process.pid, hub.defaultAgent, startedVersion, nowIso(), nowIso());
  } catch {}
  setInterval(() => set('seen_at = ?', nowIso()), BEAT_MS).unref();
  process.on('exit', () => set('seen_at = ?, ended_at = ?', nowIso(), nowIso()));
  let known = '';
  const state = { client: '', app: '', maybe: [] };
  return {
    state,
    hello(info) {
      const name = String(info?.name || '').slice(0, 80);
      if (!name || known === name) return;
      known = name;
      set('client_name = ?, client_version = ?', name, String(info.version || '').slice(0, 40));
      const save = ({ client, maybe }, programs = []) => {
        Object.assign(state, { client, maybe, app: byId(client)?.name || '' });
        set('client = ?, maybe = ?, host = ?', client, maybe.join(','), programs[0] ? `${programs[0].name}${programs[0].product ? ` (${programs[0].product})` : ''}` : '');
      };
      const first = identify(name);
      save(first);
      if (!first.client && first.maybe.length) state.ready = (async () => {
        for (let n = 0; n < 3; n += 1) { // The list of programs can fail while the PC is busy.
          const programs = await lookup().catch(() => []);
          if (programs.length) return save(identify(name, programs), programs);
          await new Promise((r) => setTimeout(r, 5000).unref());
        }
      })();
    },
    listed() { set('listed_at = ?, seen_at = ?', nowIso(), nowIso()); },
    used() { set("used_at = ?, seen_at = ?, listed_at = CASE WHEN listed_at = '' THEN ? ELSE listed_at END", nowIso(), nowIso(), nowIso()); }, // Some apps remember the tools and never ask for the list again.,
  };
}

// Is the hub program of this connection still running? After a crash Windows can give its number to another program, so the list of programs decides
// if it is newer than the connection. Until then the last sign of life counts.
function liveSessions(all, scan) {
  const newest = new Map(all.map((s) => [s.pid, s.id])); // all is sorted by start
  return all.filter((s) => {
    if (s.ended_at || newest.get(s.pid) !== s.id || !alive(s.pid)) return false;
    const p = scan?.all.get(s.pid);
    // No list, a list from before this connection, or a program that Windows says nothing about (one with administrator rights).
    if (!scan?.all.size || s.started_at > new Date(scan.at - 1000).toISOString() || p?.cmd === '?') return s.seen_at > new Date(Date.now() - 3 * BEAT_MS).toISOString();
    return Boolean(p?.cmd) && (!p.at || p.at.slice(0, 19) <= s.started_at.slice(0, 19));
  });
}
const allSessions = (hub) => hub.db.prepare('SELECT * FROM client_sessions ORDER BY started_at').all();

// Every hub program that runs now, from this copy of the hub or another one.
let last = { at: 0, all: new Map() };
async function scanPrograms(maxAgeMs, table) {
  if (table || Date.now() - last.at > maxAgeMs) {
    const at = Date.now(); const all = table || await programTable();
    if (all.size || !last.at) last = { at, all };
  }
  return last;
}

// Hub programs that cannot report themselves, because they were started with Agent Hub 1.9 or older.
export async function silentPrograms(hub, { maxAgeMs = 60000, table = null } = {}) {
  const scan = await scanPrograms(maxAgeMs, table);
  const norm = (p) => p.replace(/\//g, '\\').toLowerCase();
  const list = [...scan.all.values()].filter((p) => p.cmd && norm(p.cmd).includes(norm(MCP_SCRIPT))).map((p) => ({ pid: p.pid, at: p.at, programs: parents(scan.all, p.pid) }));
  const known = new Set(liveSessions(allSessions(hub), scan).map((s) => s.pid));
  const version = new Map(hub.db.prepare('SELECT pid, version FROM hub_windows').all().map((w) => [w.pid, w.version]));
  return list.filter((p) => !known.has(p.pid) && alive(p.pid)).map((p) => {
    const names = p.programs.map((x) => x.name.toLowerCase().replace(/\.exe$/, ''));
    const guess = names[0] === 'codex' ? identify('codex-mcp-client', p.programs) : names[0] === 'claude' ? identify('claude-code') : names[0] === 'cursor' || p.programs.some(isGrokCli) ? identify('cursor', p.programs)
      : ['agy', 'language_server'].includes(names[0]) ? identify('antigravity', p.programs) : { client: '', maybe: [] };
    return { ...p, ...guess, version: version.get(p.pid) || '', host: p.programs[0]?.name || '' };
  });
}

// The page asks every few seconds, so where a program is gets remembered for a minute.
const found = new Map();
async function findProgram(name) {
  const was = found.get(name);
  if (was && Date.now() - was.at < 60000) return was.path;
  const p = await findOnPath(name);
  found.set(name, { at: Date.now(), path: p });
  return p;
}

const STATES = {
  connected: 'Connected', restart: 'Restart needed', starting: 'Starting', closed: 'Not running', never: 'Not seen yet', not_set_up: 'Not set up', off: 'Switched off', broken: 'Problem', unknown: 'Not verified', not_found: 'Not found',
};

function lastCall(hub, client) {
  if (!client.bin) return null;
  const target = { 'claude-code': 'claude', 'gemini-cli': 'gemini' }[client.agent] || client.agent;
  const r = hub.db.prepare("SELECT status, reason, finished_at FROM agent_runs WHERE target = ? AND kind != 'discussion' AND status IN ('done', 'failed') ORDER BY finished_at DESC LIMIT 1").get(target);
  return r ? { ok: r.status === 'done', signed_in: r.status === 'done' ? true : r.reason === 'not_signed_in' ? false : null, reason: r.reason, at: r.finished_at } : null;
}

// One row for each app: what is known, how it is known, and one next step.
export async function clientRows(hub, { at = places(), checks = new Map(), silent = null, scan = null, find = findProgram } = {}) {
  const now = installedVersion();
  const files = new Map(settingsFiles(at).map((f) => [f.id, f]));
  const old = silent || await silentPrograms(hub);
  const living = new Set(liveSessions(allSessions(hub), scan || (silent ? null : last)).map((s) => s.id));
  const sessions = allSessions(hub).map((s) => ({ ...s, live: living.has(s.id) }));
  const setups = changes(hub.homeDir).filter((c) => !c.undone_at);
  const rows = await Promise.all(CLIENTS.map(async (c) => {
    const file = files.get(c.file);
    const cfg = inspect(file);
    const found = Boolean(c.bin ? await find(c.bin) : c.found(at));
    const mine = sessions.filter((s) => s.client === c.id);
    const live = mine.filter((s) => s.live);
    const silentHere = old.filter((p) => p.client === c.id);
    const setupAt = setups.filter((s) => s.file === c.file).at(-1)?.at || '';
    const stale = [...live.filter((s) => s.hub_version !== now || s.started_at < setupAt), ...silentHere];
    const last = mine.filter((s) => s.listed_at).at(-1); // The last time it really worked.
    const check = checks.get(c.file);
    let state; let detail; let next = '';
    if (stale.length) {
      const versions = [...new Set(stale.map((s) => s.hub_version || s.version).filter((v) => v !== now))];
      state = 'restart';
      detail = versions.length ? `Still runs ${versions.every(Boolean) ? `Agent Hub ${versions.join(' and ')}` : 'an older version of Agent Hub'}. Version ${now} is installed.` : 'It was open while its settings changed.';
      next = `Close ${c.name} completely and open it again.`;
    } else if (['malformed', 'unusual'].includes(cfg.state)) {
      state = 'broken'; detail = `The settings file was left alone. ${cfg.message}`; next = `Correct ${short(file.path, at)}, then look here again.`;
    } else if (live.some((s) => s.listed_at)) {
      const s = live.filter((x) => x.listed_at).at(-1);
      state = 'connected'; detail = s.used_at ? 'It loaded the tools and used them.' : 'It loaded the tools and has not used them yet.';
    } else if (live.length) {
      const waiting = live.at(-1).started_at > new Date(Date.now() - 30000).toISOString();
      state = waiting ? 'starting' : 'broken'; detail = waiting ? 'It just connected.' : 'It started Agent Hub but did not load the tools.'; next = waiting ? '' : `Close ${c.name} completely and open it again.`;
    } else if (cfg.state === 'missing' || cfg.state === 'none') {
      state = found ? 'not_set_up' : 'not_found';
      detail = found ? 'It is on this PC but does not know Agent Hub yet.' : 'It was not found on this PC.';
      if (found) next = cfg.state === 'none' || cfg.creatable ? 'Press Set up.' : `Open ${c.name} once, then look here again.`;
    } else if (!found && !last) {
      state = 'not_found'; detail = 'Agent Hub is in its settings, but the app was not found on this PC.';
    } else if (cfg.state === 'off') {
      state = 'off'; detail = 'Agent Hub is switched off in this app.'; next = `Switch agent-hub on in the settings of ${c.name}.`;
    } else if (cfg.state === 'other') {
      state = 'broken'; detail = cfg.message; next = 'Press Correct settings.';
    } else if (check && !check.ok) {
      state = 'broken'; detail = `The last test could not start Agent Hub. ${check.message}`; next = 'Look at the settings file, or set the app up again.';
    } else if (last) {
      state = 'closed'; detail = `It worked with Agent Hub ${last.hub_version} when it was last open.`; next = last.hub_version === now ? '' : `Open ${c.name} to connect with ${now}.`;
    } else {
      state = 'never'; detail = 'The settings are right, but this app has not connected yet.'; next = `Restart ${c.name}, start a new chat in it on this PC and write: "Use the agent-hub tool hub_status."`;
    }
    const lastSeen = mine.at(-1);
    const change = lastChange(hub.homeDir, c.file);
    const plan = preview(file, at);
    return {
      id: c.id, name: c.name, agent: c.agent, state, label: STATES[state], detail, next, hint: c.hint && !['connected', 'not_found'].includes(state) ? c.hint : '',
      last_seen: live.length ? nowIso().slice(0, 16) : last?.seen_at || '', open_windows: live.length + silentHere.length,
      app_version: lastSeen?.client_version || '', hub_version: lastSeen?.hub_version || '', says: lastSeen?.client_name || '', started_by: lastSeen?.host || '',
      file: c.file, path: short(file.path, at), shared: file.shared || '', setup: found || last ? ({ create: 'add', add: 'add', update: 'update' }[plan.action] || '') : '',
      undo: change ? { id: change.id, at: change.at } : null, can_check: cfg.state === 'ok', check: check || null, last_call: lastCall(hub, c),
    };
  }));
  const unknown = [...sessions.filter((s) => s.live && !s.client && s.client_name), ...old.filter((p) => !p.client)].map((s) => ({
    says: s.client_name || '', started_by: s.host || '', maybe: (Array.isArray(s.maybe) ? s.maybe : String(s.maybe || '').split(',')).map((m) => byId(m)?.name).filter(Boolean),
    hub_version: s.hub_version || s.version || '', at: s.started_at || s.at, old: (s.hub_version || s.version) !== now,
  }));
  return { version: now, clients: rows, unknown };
}
const short = (p, at) => (p.toLowerCase().startsWith(at.home.toLowerCase()) ? `~${p.slice(at.home.length)}` : p).replace(/\\/g, '/');

// Starts Agent Hub the way the app would and asks for its tools. This proves that the settings work, not that the app uses them.
export function checkFile(file) {
  const cfg = inspect(file);
  if (cfg.state !== 'ok') throw new HubError('not_ready', cfg.message || 'This app is not set up yet.', { status: 409 });
  return new Promise((resolve) => {
    const child = spawn(cfg.entry.command, cfg.entry.args, { env: { ...process.env, ...cfg.entry.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = ''; let version = '';
    const done = (ok, message, tools = 0) => { clearTimeout(timer); child.kill(); resolve({ ok, message, tools, version, at: nowIso() }); };
    const timer = setTimeout(() => done(false, 'There was no answer within 15 seconds.'), 15000);
    const send = (o) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`);
    child.on('error', (err) => done(false, `The program could not be started (${err.code || 'error'}).`));
    child.on('exit', () => done(false, 'It stopped before it answered.'));
    child.stdin.on('error', () => {});
    child.stdout.setEncoding('utf8').on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        let m; try { m = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (m.id === 1) { version = String(m.result?.serverInfo?.version || ''); send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list' }); }
        if (m.id === 2) { const n = m.result?.tools?.length || 0; done(n > 0, n ? `Agent Hub ${version} starts with these settings and offers ${n} tools.` : 'It offered no tools.', n); }
      }
    });
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: PROBE, version: startedVersion } } });
  });
}
