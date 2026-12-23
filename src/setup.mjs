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
function placeNew(from, to) {
  try { fs.linkSync(from, to); } catch (err) {
    if (err.code === 'EEXIST') throw err;
    try { fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); } catch (e) { // Some drives have no hard links.
      if (e.code !== 'EEXIST') fs.rmSync(to, { force: true }); // Half a file is worse than none.
      throw e;
    }
  }
}

// Takes a file away only if it holds what is expected. It is moved aside first, so nobody can change it between the check and the deletion.
function removeSafely(target, expected) {
  assertWritable(target);
  const real = fs.realpathSync(target);
  const aside = `${real}.agent-hub-${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.renameSync(real, aside); } catch (err) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
    throw new HubError('in_use', 'Another program is using the settings file, so it was left alone. Close the app and try again.', { status: 409 });
  }
  let problem = new HubError('changed', 'The file was changed by another program just now, so nothing was undone. Try again.', { status: 409 });
  try { if (fs.readFileSync(aside).equals(expected)) { fs.rmSync(aside); return; } } catch {
    problem = new HubError('in_use', 'Another program is using the settings file, so nothing was undone. Close the app and try again.', { status: 409 });
  }
  try { placeNew(aside, real); } catch {
    throw new HubError('changed', `The settings file could not be put back. It is kept as ${aside}.`, { status: 409 });
  }
  fs.rmSync(aside, { force: true });
  throw problem;
}

// The new file is written next to the old one and then takes its place in one step. The old file is never written over, so it cannot be left half written.
function writeSafely(target, data, expected) {
  assertWritable(target);
  const real = fs.existsSync(target) ? fs.realpathSync(target) : target; // Keeps a link a link.
  const tmp = `${real}.agent-hub-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const same = () => (expected === null ? !fs.existsSync(real) : fs.existsSync(real) && fs.readFileSync(real).equals(expected));
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', mode: expected === null ? 0o600 : (fs.statSync(real).mode & 0o777) | 0o200 });
    if (!fs.readFileSync(tmp).equals(Buffer.from(data))) throw new HubError('not_written', 'The file could not be written, so it was left alone.', { status: 500 });
    for (let n = 0; ; n += 1) {
      if (!same()) throw new HubError('changed', 'The file was changed by another program just now. Look at the changes again.', { status: 409 });
      try { if (expected === null) placeNew(tmp, real); else fs.renameSync(tmp, real); return; } catch (err) {
        if (err.code === 'EEXIST') continue; // Another program made the file just now, which same() tells the user.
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
  const plan = preview(file, at);
  if (!['create', 'add', 'update'].includes(plan.action)) return plan;
  if (expectedSha !== undefined && expectedSha !== plan.sha) throw new HubError('changed', 'The file changed since you looked at it. Look at the changes again.', { status: 409 });
  const { bytes, text } = readFile(file);
  if ((bytes === null ? '' : sha(bytes)) !== plan.sha) throw new HubError('changed', 'The file changed since you looked at it. Look at the changes again.', { status: 409 });
  fs.mkdirSync(logDir(homeDir), { recursive: true });
  const id = `setup_${crypto.randomBytes(6).toString('hex')}`;
  // The copy can hold secrets of other servers. It stays in the hub's own folder and is never synced or shown.
  if (bytes !== null) fs.writeFileSync(path.join(logDir(homeDir), `${id}.bak`), bytes, { mode: 0o600 });
  const rec = { id, seq: changes(homeDir).length, file: file.id, path: file.path, action: plan.action, at: nowIso(), after_sha: sha(plan.next), before_sha: bytes === null ? '' : sha(bytes), before_raw: bytes === null ? null : rawEntry(file.kind, text), after_entry: readEntry(file.kind, plan.next), after_text: entryText(file.kind, plan.next) };
  saveRecord(homeDir, rec); // Before the file, so a crash in between can still be undone.
  try { writeSafely(file.path, plan.next, bytes); } catch (err) {
    // The hub's own refusals happen before the file is touched. After any other error the copy stays, unless the file is certainly as it was.
    const left = (() => { try { return bytes === null ? !fs.existsSync(file.path) : fs.readFileSync(file.path).equals(bytes); } catch { return false; } })();
    if (left || err instanceof HubError) for (const ext of ['json', 'bak']) fs.rmSync(path.join(logDir(homeDir), `${id}.${ext}`), { force: true });
    throw err;
  }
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
  let now;
  try { now = readFile(file); } catch { throw new HubError('malformed', 'The settings file cannot be read now, so it was left alone.', { status: 409 }); }
  if ((now.bytes === null ? '' : sha(now.bytes)) === rec.before_sha) {
    saveRecord(homeDir, { ...rec, undone_at: nowIso() });
    return { ok: true, file: rec.file, how: 'exact', message: 'The settings file is already as it was before.' };
  }
  if (now.bytes === null) throw new HubError('gone', 'The settings file is not there any more, so there is nothing to undo.', { status: 409 });
  let how = 'exact';
  if (sha(now.bytes) === rec.after_sha) {
    if (rec.before_sha === '') removeSafely(file.path, now.bytes);
    else {
      const copy = (() => { try { return fs.readFileSync(path.join(logDir(homeDir), `${rec.id}.bak`)); } catch { return null; } })();
      if (!copy || sha(copy) !== rec.before_sha) throw new HubError('damaged', 'The copy of the old file is missing or damaged, so nothing was undone.', { status: 409 });
      writeSafely(file.path, copy, now.bytes);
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
    writeSafely(file.path, next, now.bytes);
    how = 'entry';
  }
  saveRecord(homeDir, { ...rec, undone_at: nowIso() });
  return { ok: true, file: rec.file, how, message: how === 'exact' ? 'The settings file is exactly as it was before.' : 'Only the Agent Hub entry was put back. Your other changes were kept.' };
}
