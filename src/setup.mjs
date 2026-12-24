import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, entryText, rawEntry, readEntry, restoreEntry, writeEntry } from './config_edit.mjs';
import { HubError, nowIso } from './db.mjs';
import { sanitizeText } from './secret_guard.mjs';

// Connects agent apps to the hub by adding one entry to their own settings file. Every change can be looked at first and undone later.
export const MCP_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'mcp_server.mjs');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const firstThatExists = (...list) => list.find((p) => p && fs.existsSync(p)) || '';

// The desktop app called Cursor is also sold as Grok Build. Both use the same program file, folder and settings file.
export function productOf(exe) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(path.dirname(exe), 'resources', 'app', 'product.json'), 'utf8'));
    return String(p.nameDisplay || p.nameShort || '');
  } catch { return ''; }
}

export function places(env = process.env) {
  const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
  const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const packages = (() => { try { return fs.readdirSync(path.join(local, 'Packages')); } catch { return []; } })();
  const pkg = (re) => { const n = packages.find((x) => re.test(x)); return n ? path.join(local, 'Packages', n) : ''; };
  const win = process.platform === 'win32';
  const claudeStore = win ? pkg(/^Claude_/) : '';
  // Newer versions of Claude keep their settings in Claude-Data. The older folders may still be there.
  const data = path.join(local, 'Claude-Data');
  const moved = win ? (() => { try { return fs.readdirSync(data).filter((n) => /^claude_/i.test(n)); } catch { return []; } })() : [];
  const current = moved.find((n) => claudeStore && n.toLowerCase() === path.basename(claudeStore).toLowerCase()) || (moved.length === 1 ? moved[0] : '');
  const roaming = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude');
  // With several folders and no way to tell which one is used, none is chosen.
  const claudeDir = win ? (current ? path.join(data, current) : moved.length ? '' : firstThatExists(claudeStore && path.join(claudeStore, 'LocalCache', 'Roaming', 'Claude'), roaming))
    : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support', 'Claude') : path.join(home, '.config', 'Claude');
  const cursorExe = win ? firstThatExists(path.join(local, 'Programs', 'cursor', 'Cursor.exe'), env.ProgramFiles && path.join(env.ProgramFiles, 'cursor', 'Cursor.exe')) : '';
  return { home, local, claudeDir, claudeFallback: win ? roaming : claudeDir, claudeUnclear: moved.length > 1 && !current, cursorExe, cursorProduct: cursorExe ? productOf(cursorExe) : '', codexApp: win ? pkg(/^OpenAI\.Codex_/) : '', antigravityExe: win ? firstThatExists(path.join(local, 'Programs', 'antigravity', 'Antigravity.exe')) : '' };
}

export function settingsFiles(at = places()) {
  const inHome = (...p) => path.join(at.home, ...p);
  return [
    { id: 'codex', apps: 'Codex CLI and the Codex app', kind: 'toml', path: inHome('.codex', 'config.toml'), agent: 'codex', shared: 'Codex CLI and the Codex app both read this file, so the change counts for both.' },
    { id: 'claude-code', apps: 'Claude Code', kind: 'json', path: inHome('.claude.json'), agent: 'claude-code', mustExist: true },
    { id: 'claude-desktop', apps: 'Claude Desktop', kind: 'json', path: path.join(at.claudeDir || at.claudeFallback || inHome('.config', 'Claude'), 'claude_desktop_config.json'), agent: 'claude-desktop', unclear: at.claudeUnclear ? 'Claude has several settings folders on this PC, and setup cannot tell which one it uses.' : '' },
    { id: 'antigravity', apps: 'Antigravity and its command line (agy)', kind: 'json', path: inHome('.gemini', 'config', 'mcp_config.json'), agent: 'antigravity', shared: 'Antigravity and its command line both read this file, so the change counts for both.' },
    { id: 'gemini', apps: 'Gemini CLI', kind: 'json', path: inHome('.gemini', 'settings.json'), agent: 'gemini-cli', mustExist: true },
    { id: 'grok', apps: 'Grok CLI', kind: 'toml', path: inHome('.grok', 'config.toml'), agent: 'grok' },
    { id: 'cursor', apps: 'Grok Build desktop and Cursor', kind: 'json', path: inHome('.cursor', 'mcp.json'), agent: at.cursorProduct === 'Cursor' ? 'cursor' : 'grok', alsoFine: ['cursor', 'grok'], shared: 'Grok Build desktop and Cursor both read this file, so the change counts for both.' },
  ];
}

// The program that runs the hub inside an agent app: Antigravity's own Node if it is installed, else the Node that runs this.
export function hubEntry(agent, at = places()) {
  const electron = Boolean(at.antigravityExe) || Boolean(process.versions.electron);
  return { command: at.antigravityExe || process.execPath, args: [MCP_SCRIPT], env: { ...(electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}), AGENT_HUB_AGENT: agent } };
}

const samePath = (a, b) => { const n = (p) => { const r = path.resolve(String(p)); return process.platform === 'win32' ? r.toLowerCase() : r; }; return n(a) === n(b); };
// Tells a folder apart from another one that got its name later. Some drives, such as network or FAT drives, give no usable number. Then there is no answer.
function folderId(dir) {
  const s = fs.statSync(dir, { bigint: true });
  return s.ino ? `${s.ino}${process.platform === 'win32' ? `-${s.birthtimeNs}` : ''}` : '';
}
// Where a settings file really is. Links are followed.
function whereIs(p) {
  try {
    const real = fs.lstatSync(p, { throwIfNoEntry: false }) ? fs.realpathSync(p) : path.join(fs.realpathSync(path.dirname(p)), path.basename(p));
    return { real, folder: folderId(path.dirname(real)) };
  } catch { return null; }
}
const shortName = (p) => path.join(path.basename(path.dirname(p)), path.basename(p));
const UNSURE = 'The drive of this settings file does not let setup tell folders apart, so an undo would not be safe. The file was left alone.';
const samePlace = (a, b) => Boolean(a?.folder && b?.folder && a.folder === b.folder && samePath(a.real, b.real));
function assertPlace(p, where) {
  const now = whereIs(p);
  if (!now) throw new HubError('folder_unknown', `${shortName(p)} or its folder cannot be found or opened now, so nothing was changed.`, { status: 409 });
  if (!now.folder || (where && !where.folder)) throw new HubError('folder_unsure', UNSURE, { status: 409 });
  if (!samePlace(now, where)) throw new HubError('folder_moved', `The folder of ${shortName(p)} was moved or replaced, so nothing was changed. If you do not want Agent Hub there, take the agent-hub entry out of the file yourself.`, { status: 409 });
}
// Keeps a file open in the settings folder while something is done there. Windows then refuses to rename or replace the folder.
// A program can still copy the folder and delete it, so the place is also checked before anything counts as done.
function inFolder(p, where, fn) {
  assertPlace(p, where);
  const hold = `${where.real}.agent-hub-${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd;
  try { fd = fs.openSync(hold, 'wx', 0o600); } catch {
    assertPlace(p, where);
    throw new HubError('protected', `Nothing can be written in the folder of ${shortName(p)}, so it was left alone.`, { status: 409 });
  }
  try { assertPlace(p, where); return fn(); } catch (err) {
    if (!err.extra?.where_now) assertPlace(p, where); // A folder that went away explains every other error, unless the error says where the file is now.
    throw err;
  } finally { fs.closeSync(fd); fs.rmSync(hold, { force: true }); }
}

export function readFile(file) {
  if (!fs.existsSync(file.path)) return { bytes: null, text: '' };
  const bytes = fs.readFileSync(file.path);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new ConfigError('malformed', 'It is not saved as UTF-8 text.');
  return { bytes, text };
}

function canStart(command) {
  if (/[\\/]/.test(command)) return isFile(command);
  const ends = process.platform === 'win32' ? ['', ...(process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';')] : [''];
  return (process.env.PATH || process.env.Path || '').split(path.delimiter).some((d) => d && ends.some((e) => isFile(path.resolve(d, command + e))));
}

// none: no entry | ok | other: starts something else | off: switched off in the app | malformed, unusual: left alone | missing: the app has no settings file here
export function inspect(file) {
  if (file.unclear) return { state: 'unusual', message: file.unclear };
  try {
    const { bytes, text } = readFile(file);
    if (bytes === null) return { state: 'missing', creatable: !file.mustExist && fs.existsSync(path.dirname(file.path)) };
    const entry = readEntry(file.kind, text);
    if (!entry) return { state: 'none' };
    if (entry.url || entry.httpUrl) return { state: 'unusual', message: 'Its agent-hub entry holds a web address.' };
    if (entry.enabled === false || entry.disabled === true) return { state: 'off', entry };
    const usable = typeof entry.command === 'string' && entry.command.trim() && Array.isArray(entry.args) && entry.args.every((a) => typeof a === 'string');
    const script = usable ? entry.args.find((a) => /mcp_server\.mjs$/i.test(a)) : '';
    const command = usable ? entry.command : '';
    const before = usable && script ? entry.args.slice(0, entry.args.indexOf(script)) : [];
    const usual = /^(node|bun|antigravity|electron)(\.exe)?$/i.test(path.basename(command)) && before.every((a) => /^--(no-warnings|no-deprecation|experimental-sqlite|disable-warning=\S+|max-old-space-size=\d+)$/.test(a));
    const problem = !usable ? 'Its agent-hub entry is not complete, so the app cannot start Agent Hub.'
      : !script || !samePath(script, MCP_SCRIPT) ? 'It starts another copy of Agent Hub.'
      : !canStart(command) ? 'The program that should start Agent Hub is not there any more.'
        : !usual ? 'It is started in a way that setup does not know.'
        : /antigravity\.exe$/i.test(command) && entry.env?.ELECTRON_RUN_AS_NODE !== '1' ? 'A setting that is needed to start Agent Hub is missing.'
          : entry.env?.AGENT_HUB_AGENT !== file.agent && !file.alsoFine?.includes(entry.env?.AGENT_HUB_AGENT) ? 'It uses another agent name.' : '';
    return problem ? { state: 'other', entry, message: problem } : { state: 'ok', entry };
  } catch (err) {
    return { state: err instanceof ConfigError ? err.code : 'malformed', message: err instanceof ConfigError ? err.message : 'It could not be read.' };
  }
}

// Shows an entry without anything that could be private: other people's values are only named.
// Only values that setup itself writes are shown, so a key that somebody put in the wrong place stays hidden.
const AGENTS = ['codex', 'claude-code', 'claude-desktop', 'claude', 'antigravity', 'gemini-cli', 'gemini', 'grok', 'cursor'];
const isFile = (v) => { try { return typeof v === 'string' && path.isAbsolute(v) && fs.statSync(v).isFile(); } catch { return false; } }; // Only a real file is surely a path and nothing else.
function describeEntry(entry) {
  if (!entry) return [];
  const show = (label, v, ok) => ({ line: `${sanitizeText(label).text}: ${ok ? sanitizeText(String(v)).text : '(hidden)'}`, value: JSON.stringify(v) });
  const list = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : []);
  return [
    show('command', entry.command ?? '', isFile(entry.command) || /^(node|bun|deno|)(\.exe)?$/i.test(entry.command ?? '')),
    ...(Array.isArray(entry.args) ? entry.args : []).map((a) => show('argument', a, isFile(a) && /[\\/]mcp_server\.mjs$/i.test(a))),
    ...list(entry.env).map(([k, v]) => show(k, v, k === 'AGENT_HUB_AGENT' ? AGENTS.includes(v) : k === 'ELECTRON_RUN_AS_NODE' && /^[01]$/.test(v))),
    ...list(entry).filter(([k]) => !['command', 'args', 'env', 'type'].includes(k)).map(([k, v]) => show(k, v, false)),
  ];
}
export function diffEntries(before, after) {
  const b = describeEntry(after); const [same, gone] = [[], []];
  for (const x of describeEntry(before)) {
    const i = b.findIndex((y) => y.line === x.line);
    if (i < 0) { gone.push(`- ${x.line}`); continue; }
    const [y] = b.splice(i, 1);
    same.push(x.value === y.value ? `  ${x.line}` : `~ ${x.line} (another value)`);
  }
  const lines = [...same, ...gone, ...b.map((y) => `+ ${y.line}`)];
  return (lines.some((l) => l[0] !== ' ') ? lines : [...lines, '~ (a comment, or the way it is written)']).join('\n');
}

// What setup would do with one file. Nothing is written.
export function preview(file, at = places()) {
  const now = inspect(file);
  const base = { file: file.id, apps: file.apps, path: file.path, shared: file.shared || '' };
  if (now.state === 'missing' && !now.creatable) return { ...base, action: 'skip', message: 'Not found on this PC.' };
  if (now.state === 'ok') return { ...base, action: 'none', message: 'Already set up.' };
  if (now.state === 'off') return { ...base, action: 'skip', message: 'Agent Hub is switched off in this app. Switch it on there.' };
  if (['malformed', 'unusual'].includes(now.state)) return { ...base, action: 'refuse', message: `${now.message} The file was left alone.` };
  const where = whereIs(file.path);
  if (!where?.folder) return { ...base, action: 'refuse', message: where ? UNSURE : 'Setup cannot tell where this settings file really is, so it was left alone.' };
  const { bytes, text } = readFile(file);
  if (bytes !== null && isProtected(file.path)) return { ...base, action: 'refuse', message: PROTECTED };
  const want = hubEntry(file.agent, at);
  try {
    const next = writeEntry(file.kind, text, file.kind === 'json' ? { type: 'stdio', ...want } : want);
    return { ...base, action: bytes === null ? 'create' : now.state === 'none' ? 'add' : 'update', message: now.message || '', sha: bytes === null ? '' : sha(bytes), diff: diffEntries(now.entry || null, readEntry(file.kind, next)), next };
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return { ...base, action: 'refuse', message: `${err.message} The file was left alone.` };
  }
}

const PROTECTED = 'The settings file is write-protected, so it was left alone. Allow changes to it first.';
const isProtected = (p) => { try { fs.accessSync(p, fs.constants.W_OK); return (fs.statSync(p).mode & 0o200) === 0; } catch { return true; } };
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function assertWritable(p) { if (fs.existsSync(p) && isProtected(p)) throw new HubError('protected', PROTECTED, { status: 409 }); }

// Gives a finished file its name, but never takes the place of a file that is already there.
function placeNew(from, to, folder = '') {
  try { fs.linkSync(from, to); } catch (err) {
    if (err.code === 'EEXIST') throw err;
    const data = fs.readFileSync(from); // Some drives have no hard links.
    const fd = fs.openSync(to, 'wx', 0o600);
    const mine = fs.fstatSync(fd, { bigint: true }).ino;
    try {
      if (folder && folderId(path.dirname(to)) !== folder) throw Object.assign(new Error('The folder was replaced.'), { code: 'ENOENT' });
      fs.writeFileSync(fd, data); fs.closeSync(fd);
    } catch (e) {
      try { fs.closeSync(fd); } catch { /* It is closed already. */ }
      // Half a file is taken away again, but only if this name still leads to the file made here.
      const now = (() => { try { return fs.lstatSync(to, { bigint: true }).ino; } catch { return null; } })();
      if (mine && now === mine) { fs.rmSync(to, { force: true }); throw e; }
      throw new HubError('folder_moved', `The settings folder was moved away while ${path.basename(to)} was written. In the moved folder this file may be incomplete.`, { status: 409, where_now: 'moved' });
    }
  }
}

// Gives a file that was moved aside its name back. It is not read for this, and never takes the place of another file.
function putBack(aside, real) {
  try { fs.linkSync(aside, real); } catch (err) {
    if (err.code === 'EEXIST') throw err;
    const fd = fs.openSync(real, 'wx', 0o600); // Keeps the name free on drives without hard links. Fails if there is a file already.
    const mine = fs.fstatSync(fd, { bigint: true }).ino;
    fs.closeSync(fd);
    const stillEmpty = () => { try { const s = fs.lstatSync(real, { bigint: true }); return s.ino === mine && s.size === 0n; } catch { return false; } };
    try {
      if (!stillEmpty()) throw Object.assign(new Error('Another program made this file just now.'), { code: 'EEXIST' });
      fs.renameSync(aside, real);
    } catch (e) { if (stillEmpty()) fs.rmSync(real, { force: true }); throw e; }
    return;
  }
  try { fs.rmSync(aside, { force: true }); } catch { /* The file has its name back. Only a second name for it is left. */ }
}

// Takes a file away only if it holds what is expected. It is moved aside first, so nobody can change it between the check and the deletion.
function removeSafely(target, expected, where) {
  assertWritable(target);
  assertPlace(target, where);
  const { real } = where;
  const aside = `${real}.agent-hub-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.renameSync(real, aside); } catch (err) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err; // inFolder() explains it if the folder is gone.
    throw new HubError('in_use', 'Another program is using the settings file, so it was left alone. Close the app and try again.', { status: 409 });
  }
  const sameFolder = () => { try { return folderId(path.dirname(real)) === where.folder; } catch { return false; } };
  let problem = new HubError('changed', 'The file was changed by another program just now, so nothing was undone. Try again.', { status: 409 });
  try { if (fs.readFileSync(aside).equals(expected) && sameFolder()) { fs.rmSync(aside); return; } } catch {
    problem = new HubError('in_use', 'Another program is using the settings file, so nothing was undone. Close the app and try again.', { status: 409 });
  }
  const lost = !sameFolder();
  // What was moved aside gets its name back, also if it turned out to be a file of another folder that is here now.
  for (let n = 0; ; n += 1) {
    try { putBack(aside, real); break; } catch (err) {
      const here = fs.existsSync(aside);
      if (here && n < 7 && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) { pause(100); continue; }
      throw new HubError('changed', here ? `The settings file could not be put back. It is kept as ${aside}.` : `The settings folder was moved away in the middle of the undo. In the moved folder, ${path.basename(real)} is now called ${path.basename(aside)}. Give it its old name back.`, { status: 409, where_now: here ? 'aside' : 'moved' });
    }
  }
  throw lost ? new HubError('folder_moved', `The folder of ${shortName(target)} was moved or replaced in the middle of the undo, so nothing was undone.`, { status: 409 }) : problem;
}

// The new file is written next to the old one and then takes its place in one step. The old file is never written over, so it cannot be left half written.
function writeSafely(target, data, expected, where) {
  assertWritable(target);
  const { real } = where; // Keeps a link a link.
  const tmp = `${real}.agent-hub-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const same = () => (expected === null ? !fs.existsSync(real) : fs.existsSync(real) && fs.readFileSync(real).equals(expected));
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: expected === null ? 0o600 : (fs.statSync(real).mode & 0o777) | 0o200 });
    if (!fs.readFileSync(tmp).equals(Buffer.from(data))) throw new HubError('not_written', 'The file could not be written, so it was left alone.', { status: 500 });
    for (let n = 0; ; n += 1) {
      if (!same()) throw new HubError('changed', 'The file was changed by another program just now. Look at the changes again.', { status: 409 });
      assertPlace(target, where);
      try { if (expected === null) placeNew(tmp, real, where.folder); else fs.renameSync(tmp, real); return; } catch (err) {
        if (err.code === 'EEXIST') continue; // Another program made the file just now, which same() tells the user.
        if (err.code === 'ENOENT') assertPlace(target, where);
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
        if (n === 7) throw new HubError('in_use', 'Another program is using the settings file, so it was left alone. Close the app and try again.', { status: 409 });
        pause(100);
      }
    }
  } finally { fs.rmSync(tmp, { force: true }); }
}

const logDir = (homeDir) => path.join(homeDir, 'setup');
// The check shows whether a record was damaged. Undo relies on it, so a damaged one is never used.
const checkOf = ({ check, ...rec }) => sha(JSON.stringify(rec));
function saveRecord(homeDir, rec) {
  const to = path.join(logDir(homeDir), `${rec.id}.json`);
  fs.writeFileSync(`${to}.tmp`, JSON.stringify({ ...rec, check: checkOf(rec) }, null, 2), { mode: 0o600 });
  fs.renameSync(`${to}.tmp`, to);
}
function readRecord(homeDir, id) {
  const damaged = { id, seq: 0, file: '', path: '', at: '', damaged: true };
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(logDir(homeDir), `${id}.json`), 'utf8'));
    return rec.id === id && rec.check === checkOf(rec) ? rec : damaged;
  } catch { return damaged; }
}
export function changes(homeDir) {
  try {
    return fs.readdirSync(logDir(homeDir)).filter((f) => /^setup_[a-f0-9]{12}\.json$/.test(f)).map((f) => readRecord(homeDir, f.slice(0, -5)))
      .sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq);
  } catch { return []; }
}
// Only the newest change of a file can be undone, because an older one was made to a file that looked different.
export const lastChange = (homeDir, fileId) => changes(homeDir).filter((c) => c.file === fileId && !c.undone_at).at(-1) || null;

export function apply(homeDir, file, { expectedSha, at = places() } = {}) {
  const where = whereIs(file.path); // First of all, so that everything below is about this folder.
  let plan;
  try { plan = preview(file, at); } catch (err) { assertPlace(file.path, where); throw err; }
  if (!['create', 'add', 'update'].includes(plan.action)) return plan;
  return inFolder(file.path, where, () => applyHere(homeDir, file, plan, where, expectedSha));
}
function applyHere(homeDir, file, plan, where, expectedSha) {
  if (expectedSha !== undefined && expectedSha !== plan.sha) throw new HubError('changed', 'The file changed since you looked at it. Look at the changes again.', { status: 409 });
  const { bytes, text } = readFile(file);
  if ((bytes === null ? '' : sha(bytes)) !== plan.sha) throw new HubError('changed', 'The file changed since you looked at it. Look at the changes again.', { status: 409 });
  fs.mkdirSync(logDir(homeDir), { recursive: true });
  const id = `setup_${crypto.randomBytes(6).toString('hex')}`;
  // The copy can hold secrets of other servers. It stays in the hub's own folder and is never synced or shown.
  if (bytes !== null) fs.writeFileSync(path.join(logDir(homeDir), `${id}.bak`), bytes, { mode: 0o600 });
  const rec = { id, seq: changes(homeDir).length, file: file.id, path: file.path, where, action: plan.action, at: nowIso(), after_sha: sha(plan.next), before_sha: bytes === null ? '' : sha(bytes), before_raw: bytes === null ? null : rawEntry(file.kind, text), after_entry: readEntry(file.kind, plan.next), after_text: entryText(file.kind, plan.next) };
  saveRecord(homeDir, rec); // Before the file, so a crash in between can still be undone.
  try { writeSafely(file.path, plan.next, bytes, where); } catch (err) {
    // The hub's own refusals happen before the file is touched. After any other error the copy stays, unless the file is certainly as it was.
    const left = (() => { try { return bytes === null ? !fs.existsSync(file.path) : fs.readFileSync(file.path).equals(bytes); } catch { return false; } })();
    if (left || err instanceof HubError) for (const ext of ['json', 'bak']) fs.rmSync(path.join(logDir(homeDir), `${id}.${ext}`), { force: true });
    throw err;
  }
  if (!samePlace(whereIs(file.path), where)) throw new HubError('folder_moved', `The folder of ${shortName(file.path)} was moved or replaced during setup. The agent-hub entry is in the moved folder. Look at the folder, then set up again.`, { status: 409, where_now: 'moved' });
  return { ...plan, next: undefined, change_id: id, message: 'Set up. Restart the app to connect it.' };
}

// Puts the file back. If something else in it changed since then, only our entry goes back. If our entry changed, nothing is touched.
export function undo(homeDir, changeId, files = settingsFiles()) {
  const rec = changes(homeDir).find((c) => c.id === changeId);
  if (rec?.damaged) throw new HubError('damaged', 'The record of this change is damaged, so nothing was undone.', { status: 409 });
  const file = rec && files.find((f) => f.id === rec.file);
  if (!file) throw new HubError('no_change', 'This setup change is not known.', { status: 404 });
  if (rec.undone_at) throw new HubError('already_undone', 'This was already undone.', { status: 409 });
  if (lastChange(homeDir, rec.file).id !== rec.id) throw new HubError('not_last', 'Undo the newer change to this file first.', { status: 409 });
  if (!samePath(file.path, rec.path)) throw new HubError('moved', 'The app now uses another settings file.', { status: 409 });
  if (!rec.where) throw new HubError('old_record', 'Agent Hub 2.0.1 or older made this change and did not note its exact folder, so nothing was undone. If you do not want Agent Hub there, take the agent-hub entry out of the file yourself.', { status: 409 });
  return inFolder(file.path, rec.where, () => undoHere(homeDir, file, rec));
}
function undoHere(homeDir, file, rec) {
  const note = () => saveRecord(homeDir, { ...rec, undone_at: nowIso() });
  let now;
  try { now = readFile(file); } catch { throw new HubError('malformed', 'The settings file cannot be read now, so it was left alone.', { status: 409 }); }
  if ((now.bytes === null ? '' : sha(now.bytes)) === rec.before_sha) {
    assertPlace(file.path, rec.where);
    note();
    return { ok: true, file: rec.file, how: 'exact', message: 'The settings file is already as it was before.' };
  }
  if (now.bytes === null) throw new HubError('gone', 'The settings file is not there any more, so there is nothing to undo.', { status: 409 });
  let how = 'exact';
  if (sha(now.bytes) === rec.after_sha) {
    if (rec.before_sha === '') removeSafely(file.path, now.bytes, rec.where);
    else {
      const copy = (() => { try { return fs.readFileSync(path.join(logDir(homeDir), `${rec.id}.bak`)); } catch { return null; } })();
      if (!copy || sha(copy) !== rec.before_sha) throw new HubError('damaged', 'The copy of the old file is missing or damaged, so nothing was undone.', { status: 409 });
      writeSafely(file.path, copy, now.bytes, rec.where);
    }
  } else {
    let next;
    try {
      const entry = readEntry(file.kind, now.text);
      if (entryText(file.kind, now.text) !== rec.after_text) {
        throw new HubError('entry_changed', 'The Agent Hub entry was changed after setup, so nothing was undone. Change it in the app instead.', { status: 409, diff: diffEntries(rec.after_entry, entry) });
      }
      next = restoreEntry(file.kind, now.text, rec.before_raw);
    } catch (err) {
      if (err instanceof ConfigError) throw new HubError(err.code, `${err.message} The file was left alone.`, { status: 409 });
      throw err;
    }
    writeSafely(file.path, next, now.bytes, rec.where);
    how = 'entry';
  }
  note();
  if (!samePlace(whereIs(file.path), rec.where)) return { ok: true, file: rec.file, how: 'moved', message: `The settings file was put back, but its folder was moved or replaced at the same time. Check ${shortName(file.path)} yourself.` };
  return { ok: true, file: rec.file, how, message: how === 'exact' ? 'The settings file is exactly as it was before.' : 'Only the Agent Hub entry was put back. Your other changes were kept.' };
}
