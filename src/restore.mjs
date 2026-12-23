import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HubError, nowIso } from './db.mjs';
import { git } from './worktree.mjs';

// Before an agent that may change files is called for a project, the hub remembers what the files look like, and compares them again afterwards.
// In a Git project this is kept in the project's own Git data, under refs/agent-hub, which a normal push does not send. The branch, the index
// and the files are not touched. For other folders the hub keeps the copy itself. Files that Git ignores, such as .env, are not remembered.
const MAX_BYTES = 300 * 1024 * 1024;
const KEEP = 20; // For each folder.
// Left out of the hub's own copy: folders that programs fill by themselves, and files that hold passwords.
const GENERATED = ['node_modules', '.venv', 'venv', '__pycache__', '.gradle', '.vs', 'Library', 'Temp', 'obj', '.git'].map((d) => `${d}/`).concat('.env', '.env.*').join('\n');
const ref = (id, side) => `refs/agent-hub/restore/${id}-${side}`;
const text = async (...a) => String(await git(...a)).trim();
const real = (p) => { const r = fs.realpathSync.native(p); return process.platform === 'win32' ? r.toLowerCase() : r; };

async function placeOf(hub, folder) {
  const top = await text(folder, ['rev-parse', '--show-toplevel']).catch(() => '');
  if (top) return { tree: fs.realpathSync.native(top), gitDir: await text(folder, ['rev-parse', '--absolute-git-dir']) };
  const gitDir = path.join(hub.homeDir, 'restore', `${crypto.createHash('sha1').update(real(folder)).digest('hex').slice(0, 16)}.git`);
  if (!fs.existsSync(path.join(gitDir, 'HEAD'))) {
    fs.mkdirSync(gitDir, { recursive: true });
    await git(gitDir, ['init', '-q', '--bare', '.']);
    fs.mkdirSync(path.join(gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'info', 'exclude'), `${GENERATED}\n`);
    fs.writeFileSync(path.join(gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n'); // Byte for byte.
  }
  return { tree: folder, gitDir, own: true };
}
const run = (place, args, opts = {}) => git(place.tree, ['-c', 'core.bare=false', '-c', 'core.quotePath=false', `--git-dir=${place.gitDir}`, `--work-tree=${place.tree}`, ...args], opts);
const line = async (...a) => String(await run(...a)).trim();

// Saves the files as they are now. Unsaved changes are kept byte for byte.
async function remember(hub, place, id, side) {
  const dir = path.join(hub.homeDir, 'restore');
  fs.mkdirSync(dir, { recursive: true });
  const index = path.join(dir, `${id}-${side}.index`);
  const realIndex = path.join(place.gitDir, 'index');
  const env = { GIT_INDEX_FILE: index };
  const opts = { env, timeoutMs: 90000 };
  try {
    const head = place.own ? '' : await line(place, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).catch(() => '');
    // A copy of the real index lets Git skip files that did not change.
    if ((head || place.own) && fs.existsSync(realIndex)) fs.copyFileSync(realIndex, index);
    const status = String(await run(place, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignore-submodules=all'], opts));
    const gone = []; const files = []; const skipped = [];
    let bytes = 0;
    for (const p of status.split('\0').filter(Boolean).map((l) => l.slice(3))) {
      const st = fs.lstatSync(path.join(place.tree, p), { throwIfNoEntry: false });
      if (!st) { gone.push(p); continue; }
      if (!st.isFile() || p.includes('\n')) { skipped.push(p); continue; }
      bytes += st.size;
      if (bytes > MAX_BYTES) throw new HubError('too_big', 'more than 300 MB of files are not saved in Git');
      files.push([p, st.mode & 0o111 ? '100755' : '100644']);
    }
    if (place.own) {
      await run(place, ['add', '-A', '--ignore-errors'], { ...opts, okCodes: [0, 1] }); // 1: a file that another program keeps locked was left out.
    } else {
      await run(place, head ? ['read-tree', head] : ['read-tree', '--empty'], opts);
      const save = async (list) => (list.length ? String(await run(place, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { timeoutMs: 90000, input: `${list.map(([p]) => p).join('\n')}\n` })).trim().split('\n') : []);
      let list = files;
      const shas = await save(list).catch(async () => { // Another program may keep a file locked. Leave that one out.
        list = files.filter(([p]) => { try { fs.closeSync(fs.openSync(path.join(place.tree, p), 'r')); return true; } catch { skipped.push(p); return false; } });
        return save(list);
      });
      const entries = [...gone.map((p) => `0 ${'0'.repeat(40)}\t${p}\0`), ...list.map(([p, mode], i) => `${mode} ${shas[i].trim()}\t${p}\0`)];
      if (entries.length) await run(place, ['update-index', '-z', '--index-info'], { env, input: entries.join('') });
    }
    const tree = await line(place, ['write-tree'], { env });
    const commit = await line(place, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `Agent Hub restore point ${id} (${side})`]);
    await run(place, ['update-ref', ref(id, side), commit]);
    if (place.own) { try { fs.renameSync(index, realIndex); } catch {} } // Makes the next one fast.
    return { commit, skipped };
  } finally {
    for (const f of [index, `${index}.lock`]) fs.rmSync(f, { force: true });
  }
}

const blobAt = async (place, commit, p) => String(await run(place, ['ls-tree', '-z', commit, '--', `:(literal)${p}`])).match(/^\d+ blob ([0-9a-f]+)\t/)?.[1] || '';
const asGitSaves = async (place, p, input) => String(await run(place, ['hash-object', '--stdin', '--path', p], { input })).trim();

async function changesBetween(place, before, after, skipped) {
  const parts = String(await run(place, ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--no-abbrev', before, after])).split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode, a, b, status] = parts[i].slice(1).split(' ');
    const p = parts[i + 1];
    if (skipped.includes(p) || [oldMode, newMode].includes('160000')) continue; // 160000: another Git project inside this one.
    if (status === 'M' && files.length < 500) { // Saving a file in Git can change only its line endings. That is not a change.
      if (a === b) continue;
      const saved = async (sha) => asGitSaves(place, p, await run(place, ['cat-file', 'blob', sha], { raw: true }));
      if (await saved(a) === b || await saved(b) === a) continue;
    }
    files.push({ path: p, status: { A: 'added', D: 'deleted' }[status] || 'changed' });
  }
  return files;
}

const load = (hub, id) => hub.db.prepare('SELECT * FROM restore_points WHERE run_id = ?').get(String(id));
export function restoreInfo(hub, id) {
  const r = load(hub, id);
  return r ? { state: r.state, files: JSON.parse(r.files_json), note: r.note } : null;
}

// Returns finish(), which compares the files once the agent is done. A problem here never stops the call: it is reported instead.
export async function startRestorePoint(hub, runId, folder) {
  const started = nowIso();
  let place; let before;
  try {
    place = await placeOf(hub, folder);
    before = await remember(hub, place, runId, 'before');
  } catch (err) {
    const why = err.code === 'too_big' ? err.message : 'the files could not be saved';
    return async () => ({ files: [], note: `No restore point was made, because ${why}.` });
  }
  hub.db.prepare('INSERT INTO restore_points (run_id, tree, git_dir, before_commit, skipped_json, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(runId, place.tree, place.gitDir, before.commit, JSON.stringify(before.skipped), 'open', started);
  return async () => {
    try {
      const after = await remember(hub, place, runId, 'after');
      const skipped = [...new Set([...before.skipped, ...after.skipped])];
      const files = await changesBetween(place, before.commit, after.commit, skipped);
      if (!files.length) { await forget(hub, load(hub, runId)); return { files: [], note: '' }; }
      const others = hub.db.prepare("SELECT 1 FROM restore_points p JOIN agent_runs r ON r.id = p.run_id WHERE p.tree = ? AND p.run_id != ? AND p.created_at <= ? AND (r.finished_at IS NULL OR r.finished_at >= ?)").get(place.tree, runId, nowIso(), started);
      const note = others ? 'Another agent was called for this project at the same time, so some of these changes may be from that agent.' : '';
      hub.db.prepare("UPDATE restore_points SET after_commit = ?, files_json = ?, skipped_json = ?, note = ?, state = 'changed' WHERE run_id = ?").run(after.commit, JSON.stringify(files), JSON.stringify(skipped), note, runId);
      await dropOld(hub, place, runId);
      return { files, note };
    } catch {
      return { files: [], note: 'The changes of this call could not be listed, but a restore point was saved.' };
    }
  };
}

async function forget(hub, row) {
  const place = { tree: row.tree, gitDir: row.git_dir };
  for (const side of ['before', 'after']) await git(path.dirname(row.git_dir), [`--git-dir=${place.gitDir}`, 'update-ref', '-d', ref(row.run_id, side)]).catch(() => {});
  hub.db.prepare('DELETE FROM restore_points WHERE run_id = ?').run(row.run_id);
}

async function dropOld(hub, place, newest) {
  const old = hub.db.prepare("SELECT * FROM restore_points WHERE tree = ? AND run_id != ? AND run_id NOT IN (SELECT id FROM agent_runs WHERE status = 'pending') ORDER BY created_at DESC LIMIT -1 OFFSET ?").all(place.tree, newest, KEEP - 1);
  for (const row of old) await forget(hub, row);
  if (old.length && place.own) await git(place.gitDir, ['prune', '--expire=1.hour.ago']).catch(() => {});
}

// Puts the files of one call back to how they were ('before'), or brings the agent's changes back ('after').
// A file that was changed again later is left alone, so newer work is never lost.
export async function putBack(hub, runId, to = 'before') {
  const row = load(hub, runId);
  if (!row) throw new HubError('no_restore_point', 'There is no restore point for this call.', { status: 404 });
  if (!['before', 'after'].includes(to)) throw new HubError('bad_side', 'Choose before or after.', { status: 400 });
  if (!fs.existsSync(row.tree)) throw new HubError('no_folder', 'The project folder is not there any more.', { status: 409 });
  if (hub.db.prepare("SELECT 1 FROM restore_points p JOIN agent_runs r ON r.id = p.run_id WHERE p.tree = ? AND r.status = 'pending'").get(row.tree)) {
    throw new HubError('busy', 'An agent is still working in this project. Try again when it is done.', { status: 409 });
  }
  const place = { tree: row.tree, gitDir: row.git_dir };
  let files = JSON.parse(row.files_json);
  let after = row.after_commit;
  if (!after) { // The hub was closed during the call, so compare with the files as they are now.
    const now = await remember(hub, place, runId, 'after');
    after = now.commit;
    files = await changesBetween(place, row.before_commit, after, [...JSON.parse(row.skipped_json), ...now.skipped]);
    hub.db.prepare('UPDATE restore_points SET after_commit = ?, files_json = ? WHERE run_id = ?').run(after, JSON.stringify(files), runId);
  }
  const [want, have] = to === 'before' ? [row.before_commit, after] : [after, row.before_commit];
  const root = real(place.tree);
  const done = []; const left = []; const failed = [];
  for (const { path: p } of files) {
    const full = path.join(place.tree, p);
    try {
      let parent = path.dirname(full);
      while (!fs.existsSync(parent)) parent = path.dirname(parent);
      const inside = path.relative(root, real(parent));
      if (inside.startsWith('..') || path.isAbsolute(inside)) { left.push(p); continue; } // The folder is now a link to somewhere else.
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      const [target, expected] = await Promise.all([blobAt(place, want, p), blobAt(place, have, p)]);
      let same = !expected;
      if (st) {
        const bytes = st.isFile() ? fs.readFileSync(full) : null;
        const raw = bytes && crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
        same = Boolean(expected && bytes) && (raw === expected || await asGitSaves(place, p, bytes) === expected);
      }
      if (!same) { left.push(p); continue; }
      if (!target) fs.unlinkSync(full);
      else {
        // An unchanged file is stored the way Git saves it, so Git writes it back the way it does at a checkout. Others are stored as they were.
        // Git still knows the size the unchanged file had, which shows if it did not have the line endings a checkout gives.
        const parentSha = await line(place, ['rev-parse', '--verify', '-q', `${want}^`]).catch(() => '');
        const clean = parentSha && await blobAt(place, parentSha, p) === target;
        const stored = await run(place, ['cat-file', 'blob', target], { raw: true });
        const checkout = clean ? await run(place, ['cat-file', '--filters', `${want}:${p}`], { raw: true }) : stored;
        const size = clean && Number(String(await run(place, ['ls-files', '--debug', '--', `:(literal)${p}`])).match(/\bsize: (\d+)/)?.[1]);
        const bytes = size !== checkout.length && size === stored.length ? stored : checkout;
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, bytes);
      }
      done.push(p);
    } catch { failed.push(p); }
  }
  if (done.length) hub.db.prepare('UPDATE restore_points SET state = ? WHERE run_id = ?').run(to === 'before' ? 'restored' : 'changed', runId);
  return { done, left, failed };
}
