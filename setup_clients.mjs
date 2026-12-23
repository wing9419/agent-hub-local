#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentHubDB, HUB_HOME } from './src/db.mjs';
import { saveSyncConfig } from './src/sync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SCRIPT = path.join(__dirname, 'src', 'mcp_server.mjs');
const HOME = os.homedir();

function parseCliArgs(argv) {
  const out = { syncRepo: '', branch: 'main', project: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sync-repo' && argv[i + 1]) { out.syncRepo = argv[++i]; }
    else if (a === '--add-project' && argv[i + 1]) { out.project = path.resolve(argv[++i]); }
    else if (a === '--branch' && argv[i + 1]) { out.branch = argv[++i]; }
  }
  return out;
}

function resolveRuntime() {
  if (process.platform === 'win32') {
    const agyExe = path.join(process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local'), 'Programs', 'antigravity', 'Antigravity.exe');
    if (fs.existsSync(agyExe)) {
      return { command: agyExe, args: [MCP_SCRIPT], baseEnv: { ELECTRON_RUN_AS_NODE: '1' } };
    }
  }
  return { command: process.execPath || 'node', args: [MCP_SCRIPT], baseEnv: {} };
}

function patchJsonMcpFile(filePath, serverEntry, createIfMissing = false) {
  if (!fs.existsSync(filePath)) {
    if (!createIfMissing) return { status: 'skipped (not installed)', path: filePath };
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ mcpServers: { 'agent-hub': serverEntry } }, null, 2) + '\n', 'utf8');
    return { status: 'created', path: filePath };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!fs.existsSync(`${filePath}.before-agent-hub`)) fs.writeFileSync(`${filePath}.before-agent-hub`, raw, 'utf8'); // To go back, rename this copy.
  const parsed = raw.trim() ? JSON.parse(raw) : {};
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') parsed.mcpServers = {};
  parsed.mcpServers['agent-hub'] = serverEntry;
  fs.writeFileSync(filePath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
  return { status: 'updated', path: filePath };
}

// Codex and Grok keep their servers in the same kind of file.
function patchToml(filePath, runtime, agent) {
  if (!fs.existsSync(path.dirname(filePath))) return { status: 'skipped (not installed)', path: filePath };
  let raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  if (raw && !fs.existsSync(`${filePath}.before-agent-hub`)) fs.writeFileSync(`${filePath}.before-agent-hub`, raw, 'utf8');
  const block = [
    '',
    '[mcp_servers.agent-hub]',
    `command = ${JSON.stringify(runtime.command)}`,
    `args = [${runtime.args.map((a) => JSON.stringify(a)).join(', ')}]`,
    '[mcp_servers.agent-hub.env]',
    ...Object.entries({ ...runtime.baseEnv, AGENT_HUB_AGENT: agent }).map(([k, v]) => `${k} = ${JSON.stringify(v)}`),
    '',
  ].join('\n');

  const sectionRe = /\r?\n?\[mcp_servers\.agent-hub\][\s\S]*?(?=\r?\n\[(?!(?:mcp_servers\.agent-hub\.))|$)/;
  if (sectionRe.test(raw)) {
    raw = raw.replace(sectionRe, () => block);
  } else {
    raw = raw.trimEnd() + '\n' + block;
  }
  fs.writeFileSync(filePath, raw, 'utf8');
  return { status: 'updated', path: filePath };
}

const opts = parseCliArgs(process.argv.slice(2));
if (opts.project) { // Only registers a project and leaves everything else alone.
  if (!fs.existsSync(path.join(opts.project, '.git'))) { console.error(`Not a Git repository: ${opts.project}`); process.exit(1); }
  const name = path.basename(opts.project);
  const hub = new AgentHubDB({ agentName: 'setup' });
  const { project } = hub.upsertProject({ slug: name, name, local_path: opts.project, agent: 'setup' });
  hub.close();
  console.log(`Registered ${project.slug}: ${opts.project}`);
  process.exit(0);
}
const runtime = resolveRuntime();
const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const claudeDesktopPath = process.platform === 'win32'
  ? path.join(appData, 'Claude', 'claude_desktop_config.json')
  : process.platform === 'darwin'
    ? path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
    : path.join(HOME, '.config', 'Claude', 'claude_desktop_config.json');

const targets = [
  { name: 'Antigravity', path: path.join(HOME, '.gemini', 'config', 'mcp_config.json'), agent: 'antigravity', create: fs.existsSync(path.join(HOME, '.gemini', 'config')) },
  { name: 'Gemini CLI', path: path.join(HOME, '.gemini', 'settings.json'), agent: 'gemini-cli', create: fs.existsSync(path.join(HOME, '.gemini')) },
  { name: 'Claude Desktop', path: claudeDesktopPath, agent: 'claude-desktop', create: fs.existsSync(path.dirname(claudeDesktopPath)) },
  { name: 'Claude Code', path: path.join(HOME, '.claude.json'), agent: 'claude-code', create: false },
];

console.log(`Using runtime: ${runtime.command}`);
for (const t of targets) {
  const entry = {
    command: runtime.command,
    args: runtime.args,
    env: { ...runtime.baseEnv, AGENT_HUB_AGENT: t.agent },
  };
  const res = patchJsonMcpFile(t.path, entry, t.create);
  console.log(`- ${t.name}: ${res.status} (${res.path})`);
}

for (const [name, dir, agent] of [['Codex CLI', '.codex', 'codex'], ['Grok Build', '.grok', 'grok']]) {
  const res = patchToml(path.join(HOME, dir, 'config.toml'), runtime, agent);
  console.log(`- ${name}: ${res.status} (${res.path})`);
}

if (opts.syncRepo) {
  const cfgPath = saveSyncConfig({
    enabled: true,
    mode: 'git',
    repoUrl: opts.syncRepo,
    branch: opts.branch,
    localRepoDir: path.join(HUB_HOME, 'sync-repo'),
  });
  console.log(`- Saved GitHub sync config: ${cfgPath} -> ${opts.syncRepo}`);
}

const hub = new AgentHubDB({ agentName: 'setup' });
console.log(`Device ID: ${hub.device.deviceId} | DB: ${hub.dbPath}`);
hub.close();
