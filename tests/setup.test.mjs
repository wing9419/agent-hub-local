import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { rawEntry, readEntry, restoreEntry, writeEntry } from '../src/config_edit.mjs';
import { apply, changes, diffEntries, hubEntry, inspect, lastChange, MCP_SCRIPT, places, preview, settingsFiles, undo } from '../src/setup.mjs';
import { homeEnv, rawRequest, removeDir, ROOT, startServer, tempDir } from './helpers/util.mjs';

const WANT = { command: 'C:\\new\\node.exe', args: ['C:\\hub\\mcp_server.mjs'], env: { AGENT_HUB_AGENT: 'codex', ELECTRON_RUN_AS_NODE: '1' } };
const TOML = {
  empty: '',
  noEntry: 'model = "x" # note\n[a.b]\nlist = [1, 2, # two\n  3]\nwhen = 1979-05-27 07:32:00\n',
  noLastBreak: '[a]\nb = 1',
  crlf: '\uFEFFmodel = "x"\r\n\r\n[mcp_servers.other]\r\ncommand = \'o\'\r\n',
  bareEnd: '[mcp_servers.agent-hub]\ncommand = "old" # old', emptyEnv: '[mcp_servers.agent-hub]\ncommand = "old"\n[mcp_servers.agent-hub.env]', emptyEntry: '[mcp_servers.agent-hub]',
  odd: `${'k'.repeat(900)} = 1\n`+'[x]\na.b = 1\na.c = 2\n[x.a.d]\ne = 1\n[p.q]\n[p]\nn = [+1_000, -0.5e+3, 0xDEAD_beef, inf, 2024-02-29 10:00:00.5+09:00, 07:32]\nt = { a.b = 1, a.c = 2 }\ns = """a\"""""\n[[l]]\n[l.m]\n[[l]]\n[l.m]\n',
  oldEntry: '[mcp_servers.agent-hub]\ncommand = \'C:\\old.exe\' # mine\nargs = [\n  "a",\n]\nstartup_timeout_sec = 40\n[mcp_servers.agent-hub.env]\nMY_KEY = "secret-value"\n\n# about z\n[z]\nq = """\n[mcp_servers.agent-hub]\n"""\n',
  inlineEnv: '[mcp_servers."agent-hub"]\ncommand = "old"\nenv = { "A" = "1" }\n[[many]]\nn = 1\n[[many]]\nn = 2\n[many.sub]\nn = 3\n',
  dottedEnv: '[mcp_servers.agent-hub]\ncommand = "old"\nenv.A = "1"',
};
const JSONS = {
  empty: '',
  noServers: '{\n\t"big": 12345678901234567890,\n\t"u": "\\u00e9"\n}\n',
  emptyObject: '{}',
  noEntry: '{\r\n  "mcpServers": {\r\n    "other": { "command": "o" }\r\n  },\r\n  "z": 1.0\r\n}\r\n',
  exactNumber: '{"mcpServers":{"agent-hub":{"command":"old","n":9007199254740993,"env":{"A":1.50}}}}',
  oldEntry: '{"a":[1,{"mcpServers":{"agent-hub":1}}],"mcpServers":{"x":{},"agent-hub":{"command":"old","timeout":5,"env":{"MY_KEY":"secret-value"}},"y":{"s":"}\\""}}}',
};

test('only our entry is changed, and taking it back gives the same file again', () => {
  for (const [kind, cases] of [['toml', TOML], ['json', JSONS]]) {
    for (const [name, text] of Object.entries(cases)) {
      const next = writeEntry(kind, text, WANT);
      const e = readEntry(kind, next);
      assert.deepEqual([e.command, e.args, e.env.AGENT_HUB_AGENT], [WANT.command, WANT.args, 'codex'], `${kind} ${name}`);
      assert.equal(writeEntry(kind, next, WANT), next, `${kind} ${name}: a second time changes nothing`);
      assert.equal(readEntry(kind, restoreEntry(kind, next, null)), null);
      const raw = rawEntry(kind, text);
      if (raw !== null) assert.equal(restoreEntry(kind, next, raw), text, `${kind} ${name}: back to the same bytes`);
      if (text.includes('\r\n')) assert.doesNotMatch(next, /[^\r]\n/, `${name} keeps its line breaks`);
    }
  }
  const t = writeEntry('toml', TOML.oldEntry, WANT);
  assert.match(t, /# mine/); assert.match(t, /startup_timeout_sec = 40/); assert.match(t, /MY_KEY = "secret-value"/); assert.match(t, /\n# about z\n\[z\]/);
  assert.match(writeEntry('json', JSONS.noServers, WANT), /"big": 12345678901234567890/, 'large numbers are not rounded');
  assert.equal(readEntry('json', writeEntry('json', JSONS.oldEntry, WANT)).timeout, 5);
  assert.match(writeEntry('json', JSONS.exactNumber, WANT), /"n":9007199254740993,"env":\{"A":1\.50/, 'nor inside our entry');
  const later = `${writeEntry('toml', TOML.bareEnd, WANT)}[profile]\n`;
  assert.equal(restoreEntry('toml', later, rawEntry('toml', TOML.bareEnd)), `${TOML.bareEnd}\n[profile]\n`, 'a heading after our entry is kept');
});

test('a file that is broken or written in an unusual way is refused', () => {
  const broken = ['a = ', 'a = "x', '[a', 'a = 1 b = 2', 'a = 1\na = 2', '[a]\n[a]', 'a = [1 2]', 'a = "\\q"', 'just text', 'a = 01x', 'x=T12:34:56', '[a.b.c]\n[a]\nb.d=1\n[a.b]', 'x=01', 'a=TRUE', 'a=2026-13-45', 'a=2026-02-29', 'a=25:00:00', 'a=1__0', 'a=1.', 'a=1\n[a.b]', 'a.b=1\n[a]', '[a]\nb.c=1\n[a.b]', '[a.b]\nc=1\n[a]\nb.d=1', 'a={b={c=1}, b.d=2}', 'a=[]\n[[a]]', '[[a]]\n[a]', 'a = "\u0001"', 'a = 1\u00a0', '[mcp_servers.agent-hub]\ncommand = "x\n'];
  for (const text of broken) assert.throws(() => writeEntry('toml', text, WANT), { code: 'malformed' }, text);
  for (const text of ['{', '[]', '{"a":1,}', '// note\n{}', '"x"']) assert.throws(() => writeEntry('json', text, WANT), { code: 'malformed' }, text);
  for (const text of ['mcp_servers = { agent-hub = { command = "x" } }', '[mcp_servers]\nagent-hub = { command = "x" }', '[mcp_servers]\nagent-hub.command = "x"', '[mcp_servers.agent-hub.env]\nA = "1"\n[b]\n[mcp_servers.agent-hub]\ncommand = "x"']) {
    assert.throws(() => writeEntry('toml', text, WANT), { code: 'unusual' }, text);
  }
  for (const text of ['{"mcpServers":[]}', '{"mcpServers":{"agent-hub":{},"agent-hub":{}}}', '{"mcpServers":{"agent-hub":"x"}}', '{"mcpServers":{},"mcpServers":{}}']) assert.throws(() => writeEntry('json', text, WANT), { code: 'unusual' }, text);
});

function lab(fn) {
  const root = tempDir();
  const home = path.join(root, 'home ü');
  const env = homeEnv(home);
  for (const d of ['.codex', '.grok', '.cursor', 'hub']) fs.mkdirSync(path.join(home, d), { recursive: true });
  const at = places(env);
  const files = settingsFiles(at);
  const file = (id) => files.find((f) => f.id === id);
  const put = (id, text) => fs.writeFileSync(file(id).path, text);
  const get = (id) => (fs.existsSync(file(id).path) ? fs.readFileSync(file(id).path, 'utf8') : null);
  const hub = path.join(home, 'hub');
  const done = () => removeDir(root);
  try { const r = fn({ home, env, at, files, file, put, get, hub }); if (r?.then) return r.finally(done); done(); return r; } catch (e) { done(); throw e; }
}

test('setup can be repeated, and undo gives back the exact file', () => lab(({ hub, file, at, put, get, files }) => {
  put('codex', TOML.oldEntry);
  const first = apply(hub, file('codex'), { at });
  assert.equal(inspect(file('codex')).state, 'ok');
  assert.equal(preview(file('codex'), at).action, 'none');
  const was = get('codex');
  assert.equal(apply(hub, file('codex'), { at }).change_id, undefined);
  assert.deepEqual([get('codex'), changes(hub).length], [was, 1], 'the second time changes nothing');
  assert.equal(undo(hub, first.change_id, files).how, 'exact');
  assert.equal(get('codex'), TOML.oldEntry);
  assert.throws(() => undo(hub, first.change_id, files), { code: 'already_undone' });

  const made = apply(hub, file('cursor'), { at });
  assert.equal(readEntry('json', get('cursor')).env.AGENT_HUB_AGENT, 'grok');
  undo(hub, made.change_id, files);
  assert.equal(get('cursor'), null, 'a file that setup made is taken away again');
  assert.ok(fs.readdirSync(path.dirname(file('codex').path)).every((f) => f === 'config.toml'), 'no extra files are left next to the settings');
}));

test('undo keeps later changes to other settings, and refuses when our entry was changed', () => lab(({ hub, file, at, put, get, files }) => {
  put('grok', 'model = "a"\n'); put('cursor', JSONS.oldEntry);
  const g = apply(hub, file('grok'), { at }); const c = apply(hub, file('cursor'), { at });
  put('grok', get('grok').replace('"a"', '"b"')); put('cursor', get('cursor').replace('"y"', '"new"'));
  assert.equal(undo(hub, g.change_id, files).how, 'entry');
  assert.equal(get('grok').trim(), 'model = "b"');
  undo(hub, c.change_id, files);
  assert.equal(get('cursor'), JSONS.oldEntry.replace('"y"', '"new"'));

  const again = apply(hub, file('cursor'), { at });
  const edited = get('cursor').replace('"secret-value"', '"other-secret"'); put('cursor', edited);
  assert.throws(() => undo(hub, again.change_id, files), (e) => e.code === 'entry_changed' && !/secret/.test(JSON.stringify(e.extra) + e.message));
  assert.equal(get('cursor'), edited);
  put('cursor', edited.replace('"other-secret"', '"secret-value"').replace('"timeout":5', '"timeout": 5')); // Only written differently, as an app does when it saves.
  assert.equal(undo(hub, again.change_id, files).how, 'entry');
  const toml = apply(hub, file('grok'), { at });
  for (const extra of ['# my note\nx = 1\n', '[mcp_servers.agent-hub.custom]\ny = 1\n']) {
    const was = get('grok'); put('grok', was + extra);
    assert.throws(() => undo(hub, toml.change_id, files), { code: 'entry_changed' }, 'nothing the user added is lost');
    assert.equal(get('grok'), was + extra); put('grok', was);
  }
  apply(hub, file('cursor'), { at });
  put('cursor', '{ broken');
  assert.throws(() => undo(hub, lastChange(hub, 'cursor').id, files), { code: 'malformed' });
  assert.equal(get('cursor'), '{ broken');
}));

test('two setups in a row are undone in order, and a crash before the file was written is harmless', () => lab(({ hub, file, at, put, get, files }) => {
  put('grok', 'a = 1\n');
  const one = apply(hub, file('grok'), { at });
  put('grok', get('grok').replace(/AGENT_HUB_AGENT = .*/, 'AGENT_HUB_AGENT = "wrong"'));
  const two = apply(hub, file('grok'), { at });
  assert.throws(() => undo(hub, one.change_id, files), { code: 'not_last' });
  undo(hub, two.change_id, files);
  assert.equal(lastChange(hub, 'grok').id, one.change_id);
  assert.throws(() => undo(hub, one.change_id, files), { code: 'entry_changed' }, 'the entry has the name that was changed by hand');
  put('grok', 'a = 1\n');
  assert.match(undo(hub, one.change_id, files).message, /already as it was/);
}));

test('a file that changed after the preview, a broken file and a switched-off entry are left alone', () => lab(({ hub, file, at, put, get }) => {
  put('codex', 'a = 1\n');
  const { sha } = preview(file('codex'), at);
  put('codex', 'a = 2\n');
  assert.throws(() => apply(hub, file('codex'), { at, expectedSha: sha }), { code: 'changed' });
  assert.equal(get('codex'), 'a = 2\n');
  for (const [text, action] of [['a = [', 'refuse'], ['[mcp_servers.agent-hub]\ncommand = "x"\nenabled = false\n', 'skip']]) {
    put('codex', text);
    assert.equal(apply(hub, file('codex'), { at }).action, action);
    assert.equal(get('codex'), text);
  }
  fs.writeFileSync(file('codex').path, Buffer.from([0xff, 0xfe, 0x61, 0x00]));
  assert.equal(preview(file('codex'), at).action, 'refuse', 'another text format');
  assert.deepEqual(changes(hub), []);
}));

test('the settings of Claude Desktop are found in the folder it uses now', { skip: process.platform !== 'win32' }, () => lab(({ home, env }) => {
  const [store, moved] = [path.join(home, 'local', 'Packages', 'Claude_x1', 'LocalCache', 'Roaming', 'Claude'), path.join(home, 'local', 'Claude-Data', 'claude_x1')];
  fs.mkdirSync(store, { recursive: true });
  assert.equal(places(env).claudeDir, store);
  fs.mkdirSync(moved, { recursive: true });
  assert.equal(places(env).claudeDir, moved);
  fs.renameSync(path.join(home, 'local', 'Packages', 'Claude_x1'), path.join(home, 'local', 'Packages', 'Other'));
  assert.equal(places(env).claudeDir, moved, 'also when the program folder is not there');
  fs.mkdirSync(path.join(home, 'local', 'Claude-Data', 'claude_x2'));
  fs.mkdirSync(path.join(home, 'roaming', 'Claude'), { recursive: true });
  assert.equal(preview(settingsFiles(places(env)).find((f) => f.id === 'claude-desktop')).action, 'refuse', 'no guess between two, and not the old folder either');
  assert.ok(settingsFiles(places(env)).every((f) => f.path.startsWith(home)), 'no test can reach a real settings file');
}));

test('a file that another program makes or changes at the last moment is kept', () => lab(({ hub, file, at, put, get, files }) => {
  const [link, rename] = [fs.linkSync, fs.renameSync]; const target = file('cursor').path;
  fs.linkSync = (a, b) => { if (b === target) fs.writeFileSync(target, '{"theirs":1}'); return link(a, b); };
  try { assert.throws(() => apply(hub, file('cursor'), { at }), { code: 'changed' }); } finally { fs.linkSync = link; }
  assert.equal(get('cursor'), '{"theirs":1}');
  fs.rmSync(target);
  const same = preview(file('cursor'), at).next;
  fs.linkSync = (a, b) => { if (b === target) fs.writeFileSync(target, same); return link(a, b); };
  try { assert.throws(() => apply(hub, file('cursor'), { at }), { code: 'changed' }); } finally { fs.linkSync = link; }
  assert.deepEqual([get('cursor'), changes(hub)], [same, []], 'a file that setup did not make cannot be undone, even if it is the same');
  fs.rmSync(target);
  const id = apply(hub, file('cursor'), { at }).change_id; const edited = `${get('cursor')} `;
  fs.renameSync = (a, b) => { if (a === fs.realpathSync(target)) put('cursor', edited); return rename(a, b); };
  try { assert.throws(() => undo(hub, id, files), { code: 'changed' }); } finally { fs.renameSync = rename; }
  assert.equal(get('cursor'), edited);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mcp.json']);
  put('cursor', edited.trimEnd() + '\n');
  const read = fs.readFileSync; const busy = (p) => { if (String(p).endsWith('.tmp') && String(p).includes('mcp.json')) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); };
  fs.readFileSync = (p, ...a) => { busy(p); return read(p, ...a); };
  try { assert.throws(() => undo(hub, id, files), { code: 'in_use' }); } finally { fs.readFileSync = read; }
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['mcp.json'], 'the file has its own name again');
  assert.equal(undo(hub, id, files).how, 'exact');
}));

test('damaged copies and records are never used, and a file that cannot be written keeps everything', () => lab(({ hub, file, at, put, get, files }) => {
  const log = (n) => path.join(hub, 'setup', n);
  put('grok', 'a = 1\n');
  const id = apply(hub, file('grok'), { at }).change_id; const now = get('grok');
  const [rec, bak] = [fs.readFileSync(log(`${id}.json`), 'utf8'), fs.readFileSync(log(`${id}.bak`))];
  const refused = () => { assert.throws(() => undo(hub, id, files), { code: 'damaged' }); assert.equal(get('grok'), now); };
  fs.writeFileSync(log(`${id}.bak`), '{'); refused();
  fs.rmSync(log(`${id}.bak`)); refused();
  fs.writeFileSync(log(`${id}.bak`), bak);
  for (const bad of [rec.replace('"add"', '"create"').replace(/"before_sha": "[^"]*"/, '"before_sha": ""'), rec.slice(0, 40), rec.replace('{', '{ "undone_at": "",'), '{}']) { fs.writeFileSync(log(`${id}.json`), bad); refused(); }
  fs.writeFileSync(log(`${id}.json`), rec);
  fs.chmodSync(file('grok').path, 0o444);
  assert.throws(() => undo(hub, id, files), { code: 'protected' });
  fs.chmodSync(file('grok').path, 0o644);
  assert.equal(undo(hub, id, files).how, 'exact');

  fs.chmodSync(file('grok').path, 0o444);
  assert.equal(apply(hub, file('grok'), { at }).action, 'refuse');
  fs.chmodSync(file('grok').path, 0o644);
  const real = fs.renameSync;
  fs.renameSync = (a, b) => { if (b === fs.realpathSync(file('grok').path)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return real(a, b); };
  try { assert.throws(() => apply(hub, file('grok'), { at }), { code: 'in_use' }); } finally { fs.renameSync = real; }
  assert.equal(get('grok'), 'a = 1\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file('grok').path)), ['config.toml'], 'no copy with settings is left behind');
  for (const broken of ['{"mcpServers":{"agent-hub":{"command":"","args":[]}}}', JSON.stringify({ mcpServers: { 'agent-hub': { ...hubEntry('grok', at), command: '' } } }), JSON.stringify({ mcpServers: { 'agent-hub': { ...hubEntry('grok', at), args: MCP_SCRIPT } } }), JSON.stringify({ mcpServers: { 'agent-hub': { ...hubEntry('grok', at), args: ['--version', MCP_SCRIPT] } } }), JSON.stringify({ mcpServers: { 'agent-hub': { ...hubEntry('grok', at), args: ['--experimental-loader', MCP_SCRIPT] } } }), JSON.stringify({ mcpServers: { 'agent-hub': { ...hubEntry('grok', at), command: MCP_SCRIPT } } })]) {
    put('cursor', broken); assert.equal(preview(file('cursor'), at).action, 'update', 'an entry that cannot start is not called connected');
  }
}));

test('a preview shows no values that could be secret', () => lab(({ file, at, put }) => {
  put('cursor', '{"mcpServers":{"agent-hub":{"command":"x","args":["--token","hunter2"],"env":{"API_KEY":"hunter2"},"headers":{"a":"hunter2"}},"b":{"env":{"K":"hunter2"}}}}');
  const p = preview(file('cursor'), at);
  assert.doesNotMatch(JSON.stringify({ ...p, next: '' }), /hunter2/);
  assert.match(p.diff, /API_KEY: \(hidden\)/);
  put('cursor', JSON.stringify({ mcpServers: { 'agent-hub': { command: 'C:\\tool.exe /p hunter2', args: ['--key=hunter2/mcp_server.mjs'], env: { AGENT_HUB_AGENT: 'hunter2', ELECTRON_RUN_AS_NODE: 'hunter2' } } } }));
  assert.doesNotMatch(preview(file('cursor'), at).diff, /hunter2/, 'also in values that setup knows');
  assert.match(diffEntries({ command: 'node', env: { K: 'a' } }, { command: 'node', env: { K: 'b' } }), /~ K: \(hidden\) \(another value\)/, 'a hidden change is still visible as a change');
  assert.match(p.shared, /Cursor both read this file/);
}));

test('the setup program only shows the changes until it is told to make them', () => lab(({ env, get, put, hub }) => {
  put('codex', 'a = 1\n');
  const setup = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'setup_clients.mjs'), ...args], { env: { ...process.env, ...env, AGENT_HUB_HOME: hub, AGENT_HUB_DB_PATH: path.join(hub, 'hub.db') }, encoding: 'utf8', input: '' });
  assert.match(setup().stdout, /\+ command: [\s\S]*Nothing was changed/);
  assert.equal(get('codex'), 'a = 1\n');
  for (const url of ['https://me:hunter2@example.com/x.git', '#test', 'ssh://git:hunter2@[::1]/x.git', 'https://example.com/x?token=hunter2']) {
    const s = setup('--only', 'gemini', '--sync-repo', url); assert.equal(s.status, 1); assert.doesNotMatch(s.stdout + s.stderr, /hunter2/);
  }
  assert.match(setup('--only', 'gemini', '--sync-repo', 'https://example.com/x.git').stdout, /will use https:\/\/example\.com\/x\.git[\s\S]*Nothing was changed/);
  assert.deepEqual(fs.readdirSync(hub), [], 'a preview writes nothing, also no sync settings');
  assert.equal(setup('--yse').status, 1);
  assert.equal(setup('--only', 'codx', '--yes').status, 1);
  assert.match(setup('--only', 'codex', '--yes').stdout, /Set up\. Restart the app/);
  assert.equal(get('grok'), null, 'only the chosen app');
  assert.match(setup('--list').stdout, /setup_[a-f0-9]{12}/);
  assert.match(setup('--undo', 'all').stdout, /exactly as it was/);
  assert.equal(get('codex'), 'a = 1\n');
}));

test('on the dashboard only the user can set up, after seeing the change', () => lab(async ({ env, home, get, put }) => {
  put('grok', 'a = 1\n');
  const srv = await startServer(path.join(home, 'hub'), env);
  const press = async (url, body = {}, headers = { 'sec-fetch-site': 'same-origin', origin: srv.base }) => {
    const r = await rawRequest(srv.port, { method: 'POST', path: url, headers: { host: `127.0.0.1:${srv.port}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: r.status, ...JSON.parse(r.text) };
  };
  try {
    for (const what of ['preview', 'apply', 'check']) assert.equal((await press(`/api/setup/grok/${what}`, {}, {})).status, 403, what);
    assert.equal((await press('/api/setup/grok/apply')).code, 'look_first');
    const p = await press('/api/setup/grok/preview');
    assert.equal(p.action, 'add'); assert.equal(p.next, undefined);
    assert.equal(get('grok'), 'a = 1\n');
    const a = await press('/api/setup/grok/apply', { sha: p.sha });
    assert.equal(a.status, 200);
    const c = await press('/api/setup/grok/check');
    assert.equal(c.ok, true, c.message);
    const row = (await srv.get('/api/clients')).clients.find((x) => x.id === 'grok-cli');
    assert.notEqual(row.state, 'connected', 'a test by the hub does not count as the app');
    assert.equal((await press(`/api/setup/${a.change_id}/undo`, {}, {})).status, 403);
    assert.equal((await press(`/api/setup/${a.change_id}/undo`)).how, 'exact');
    assert.equal(get('grok'), 'a = 1\n');
  } finally { await srv.stop(); }
}));
