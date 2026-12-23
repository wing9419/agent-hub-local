import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { removeDir, ROOT, tempDir, waitFor } from './helpers/util.mjs';

test('after an update, a window with old code is shown to the user and its agent is told', async () => {
  const home = tempDir();
  const app = path.join(home, 'app');
  for (const d of ['src', 'public']) fs.cpSync(path.join(ROOT, d), path.join(app, d), { recursive: true });
  const version = (v) => fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ type: 'module', version: v }));
  version('5.0.0');
  const env = { ...process.env, AGENT_HUB_HOME: path.join(home, 'data'), AGENT_HUB_DB_PATH: path.join(home, 'data', 'hub.db'), AGENT_HUB_AGENT: 'codex' };
  const child = spawn(process.execPath, [path.join(app, 'src', 'mcp_server.mjs')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (name) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { sync: false } } })}\n`);
    return JSON.parse((await lines.next()).value).result.content.map((c) => c.text);
  };
  const attention = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    const { AgentHubDB } = await import(${JSON.stringify(pathToFileURL(path.join(app, 'src', 'db.mjs')).href)});
    const hub = new AgentHubDB(); console.log(JSON.stringify(hub.getAttention().filter((a) => a.type === 'old_window'))); hub.close();`], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  try {
    assert.equal((await ask('hub_status')).length, 1);
    assert.deepEqual(attention(), []);
    version('5.1.0');
    assert.match((await ask('list_tasks'))[1], /updated to 5\.1\.0, but this window still runs 5\.0\.0/);
    assert.equal((await ask('list_tasks')).length, 1, 'told once, and again with hub_status');
    assert.equal((await ask('hub_status')).length, 2);
    const [w] = attention();
    assert.deepEqual([w.agent, w.count, w.version, w.installed], ['codex', 1, '5.0.0', '5.1.0']);
    child.kill();
    await waitFor(() => attention().length === 0, { label: 'the closed window to disappear' });
  } finally { child.kill(); removeDir(home); }
});

test('setup connects Codex and Grok, keeps their other settings, and leaves out apps that are not there', () => {
  const home = tempDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'roaming'), AGENT_HUB_HOME: path.join(home, 'data'), AGENT_HUB_DB_PATH: path.join(home, 'data', 'hub.db') };
  const setup = () => execFileSync(process.execPath, [path.join(ROOT, 'setup_clients.mjs')], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const toml = path.join(home, '.grok', 'config.toml');
  try {
    assert.match(setup(), /Codex CLI: skipped[\s\S]*Grok Build: skipped/);
    assert.equal(fs.existsSync(path.join(home, '.grok')), false);
    fs.mkdirSync(path.join(home, '.grok')); fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(toml, 'model = "x"\n\n[mcp_servers.other]\ncommand = "o"\n');
    setup(); const once = fs.readFileSync(toml, 'utf8'); setup();
    assert.equal(fs.readFileSync(toml, 'utf8').trim(), once.trim(), 'running it again changes nothing');
    assert.match(once, /^model = "x"[\s\S]*\[mcp_servers\.other\]\ncommand = "o"[\s\S]*\[mcp_servers\.agent-hub\][\s\S]*AGENT_HUB_AGENT = "grok"/);
    assert.match(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'), /AGENT_HUB_AGENT = "codex"/);
  } finally { removeDir(home); }
});
