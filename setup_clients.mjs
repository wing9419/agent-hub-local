#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { AgentHubDB, HUB_HOME } from './src/db.mjs';
import { apply, changes, preview, settingsFiles, undo } from './src/setup.mjs';
import { sanitizeText } from './src/secret_guard.mjs';
import { saveSyncConfig } from './src/sync.mjs';


function parseCliArgs(argv) {
  const out = { syncRepo: '', branch: 'main', yes: false, only: [], undo: '', list: false, project: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sync-repo' && argv[i + 1]) { out.syncRepo = argv[++i]; }
    else if (a === '--yes') { out.yes = true; }
    else if (a === '--only' && argv[i + 1]) { out.only = argv[++i].split(',').map((x) => x.trim()).filter(Boolean); }
    else if (a === '--undo' && argv[i + 1]) { out.undo = argv[++i]; }
    else if (a === '--list') { out.list = true; }
    else if (a === '--branch' && argv[i + 1]) { out.branch = argv[++i]; }
    else if (a === '--add-project' && argv[i + 1]) { out.project = path.resolve(argv[++i]); }
    else { console.error(`Not known: ${a}. You can use --yes, --only NAMES, --undo ID or all, --list, --add-project FOLDER, --sync-repo URL and --branch NAME.`); process.exit(1); }
  }
  return out;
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
const files = settingsFiles();
const say = (l = '') => console.log(l);
const indent = (s) => s.split('\n').map((l) => `    ${l}`).join('\n');

function fail(message) { console.error(message); process.exit(1); }

if (opts.undo) {
  const all = opts.undo === 'all';
  const list = all ? changes(HUB_HOME).filter((c) => !c.undone_at).reverse() : changes(HUB_HOME).filter((c) => c.id === opts.undo);
  if (!list.length) fail(all ? 'There is nothing to undo.' : `This setup change is not known: ${opts.undo}`);
  let problem = false;
  for (const c of list) {
    try { say(`- ${c.path}: ${undo(HUB_HOME, c.id, files).message}`); } catch (err) { problem = true; say(`- ${c.path}: ${err.message}`); if (err.extra?.diff) say(indent(err.extra.diff)); }
  }
  process.exit(problem ? 1 : 0);
}
if (opts.list) {
  const done = changes(HUB_HOME);
  for (const c of done) say(`${c.id}  ${c.at.slice(0, 16).replace('T', ' ')}  ${c.path}${c.damaged ? 'the record is damaged' : ''}${c.undone_at ? '  (undone)' : ''}`);
  if (!done.length) say('Setup has not changed anything yet.');
  process.exit(0);
}

const wrong = opts.only.filter((id) => !files.some((f) => f.id === id));
if (wrong.length) fail(`Not known: ${wrong.join(', ')}. Choose from: ${files.map((f) => f.id).join(', ')}`);
const plans = files.filter((f) => !opts.only.length || opts.only.includes(f.id)).map((f) => ({ f, p: preview(f) }));
for (const { f, p } of plans) {
  say(`- ${p.apps} (${f.id}): ${{ create: 'will be set up', add: 'will be set up', update: 'will be corrected', none: 'already set up', skip: 'skipped', refuse: 'not changed' }[p.action]}. ${p.action === 'none' ? '' : p.message}`.trimEnd());
  if (p.diff) say(`    ${p.path}${p.shared ? `\n    ${p.shared}` : ''}\n${indent(p.diff)}`);
}
const repo = opts.syncRepo;
const secret = (() => { try { const u = new URL(repo); return Boolean(u.password || (u.username && /^https?:$/.test(u.protocol))); } catch { return repo.includes('://'); } })();
if (repo && (secret || !/^((https?|ssh|file):\/\/[^\s?#]+|[\w.-]+@[\w.-]+:[^\s?#]+)$/.test(repo) || sanitizeText(repo).text !== repo)) {
  fail('This is not an address Agent Hub can use for sync. Give a plain one, for example https://github.com/you/agent-hub-data.git, without a name, password or token in it. Git asks for those itself.');
}
if (repo) say(`- GitHub sync: will use ${repo} (${opts.branch})`);
const todo = plans.filter(({ p }) => p.diff);
const any = todo.length > 0 || Boolean(repo);
let go = opts.yes || !any;
if (!go) {
  if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    go = /^y(es)?$/i.test((await rl.question('\nMake these changes? A copy of each file is kept. [y/N] ')).trim());
    rl.close();
  }
  if (!go) say('\nNothing was changed. Run it again with --yes to make these changes, or with --only and the names in brackets to choose.');
}
let failed = false;
if (go) {
  for (const { f, p } of todo) {
    try { const done = apply(HUB_HOME, f, { expectedSha: p.sha }); say(`- ${f.id}: ${done.message} To undo: node setup_clients.mjs --undo ${done.change_id}`); } catch (err) { failed = true; say(`- ${f.id}: ${err.message}`); }
  }
  if (todo.length) say('\nClose these apps completely and open them again. The Apps page of the dashboard then shows which ones are really connected.');
}

if (go && opts.syncRepo) {
  saveSyncConfig({
    enabled: true,
    mode: 'git',
    repoUrl: opts.syncRepo,
    branch: opts.branch,
    localRepoDir: path.join(HUB_HOME, 'sync-repo'),
  });
  say(`- GitHub sync now uses ${repo}.`);
}

if (!go) process.exit(0);
const hub = new AgentHubDB({ agentName: 'setup' });
console.log(`Device ID: ${hub.device.deviceId} | DB: ${hub.dbPath}`);
hub.close();
if (failed) process.exitCode = 1;
