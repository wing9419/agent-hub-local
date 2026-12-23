import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HubError } from './db.mjs';

// Git work for jobs. Each job is built in its own temporary copy (a Git worktree), so the project folder stays as it is until the user accepts.
// The project's Git hooks never run, and Git is always told which repository to use, so a changed .git file in the copy has no effect.
const SAFE = ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'core.fsmonitor=false', '-c', 'core.longpaths=true', '-c', 'commit.gpgsign=false',
  '-c', 'user.name=Agent Hub', '-c', 'user.email=agent-hub@localhost'];

export function git(cwd, args, { okCodes = [0], timeoutMs = 120000, env = {}, input, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...SAFE, ...args], { cwd, timeout: timeoutMs, windowsHide: true, encoding: raw ? 'buffer' : 'utf8', maxBuffer: 320 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', ...env } }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      if (okCodes.includes(code)) return resolve(raw ? stdout : Object.assign(new String(stdout), { code }));
      reject(new HubError('git', `Git could not ${args.find((a) => /^[a-z]/.test(a))}: ${String(stderr || stdout || err.message).trim().slice(0, 400)}`));
    });
    if (input !== undefined) child.stdin.on('error', () => {}).end(input);
  });
}
const line = async (...a) => String(await git(...a)).trim();
const inCopy = (copy, args, opts) => git(copy.dir, [`--git-dir=${copy.gitDir}`, `--work-tree=${copy.dir}`, ...args], opts);

// What the project folder looks like now. `print` changes when any file that Git does not ignore changes.
export async function projectState(folder) {
  const top = await line(folder, ['rev-parse', '--show-toplevel']).catch(() => '');
  if (!top || fs.realpathSync.native(top) !== fs.realpathSync.native(folder)) throw new HubError('not_git', 'Jobs need a project folder that is a Git repository.', { status: 400 });
  const branch = await line(folder, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
  const head = await line(folder, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => '');
  if (!branch || !head) throw new HubError('no_branch', 'The project needs at least one commit and a branch that is checked out.', { status: 400 });
  const status = String(await git(folder, ['status', '--porcelain', '-z', '--untracked-files=all']));
  const dirty = status.split('\0').filter((l) => /^.. /.test(l)).map((l) => l.slice(3));
  const stamps = dirty.map((f) => { try { const s = fs.statSync(path.join(folder, f)); return `${s.size}:${s.mtimeMs}`; } catch { return 'gone'; } });
  return { branch, head, dirty, print: crypto.createHash('sha1').update([branch, head, status, ...stamps].join('\n')).digest('hex') };
}

export async function makeCopy(folder, dir, branch, base) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  if (fs.existsSync(dir)) await removeCopy(folder, { dir, branch });
  await git(folder, ['worktree', 'add', '-q', '-B', branch, dir, base]);
  return { dir, branch, gitDir: path.resolve(dir, await line(dir, ['rev-parse', '--absolute-git-dir'])) };
}

// Puts the copy back to a saved version. Files that Git ignores, such as installed packages, stay.
export async function resetCopy(copy, commit) {
  await inCopy(copy, ['reset', '-q', '--hard', commit]);
  await inCopy(copy, ['clean', '-fdq']);
}
export const copyIsClean = async (copy) => !String(await inCopy(copy, ['status', '--porcelain', '--untracked-files=all'])).trim();

// Saves everything the builder did. Returns '' if nothing changed.
export async function saveCopy(copy, message) {
  await inCopy(copy, ['add', '-A']);
  if ((await inCopy(copy, ['diff', '--cached', '--quiet'], { okCodes: [0, 1] })).code === 0) return '';
  await inCopy(copy, ['commit', '-q', '--no-verify', '-m', message]);
  return String(await inCopy(copy, ['rev-parse', 'HEAD'])).trim();
}

export const diffOf = async (folder, from, to) => String(await git(folder, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', from, to]));
export async function filesOf(folder, from, to) {
  const names = String(await git(folder, ['diff', '--no-renames', '--name-status', '-z', from, to])).split('\0');
  const counts = String(await git(folder, ['diff', '--no-renames', '--numstat', from, to])).split('\n').filter(Boolean).map((l) => l.split('\t'));
  const files = [];
  for (let i = 0; i + 1 < names.length; i += 2) files.push({ status: names[i], path: names[i + 1] });
  return { files, lines: counts.reduce((n, [a, d]) => n + (Number(a) || 0) + (Number(d) || 0), 0) };
}

// The project moved on while the job was built. Puts the job's change on top of the new version, or returns '' if both changed the same lines.
export async function moveOnto(folder, copy, { base, head, onto, message }) {
  const merged = await git(folder, ['merge-tree', '--write-tree', `--merge-base=${base}`, onto, head], { okCodes: [0, 1] });
  if (merged.code) return '';
  const commit = await line(folder, ['commit-tree', String(merged).split('\n')[0].trim(), '-p', onto, '-m', message]);
  await resetCopy(copy, commit);
  return commit;
}

export const sameFiles = async (folder, a, b) => a === b || (await line(folder, ['rev-parse', `${a}^{tree}`])) === (await line(folder, ['rev-parse', `${b}^{tree}`]));

// Adds the finished work to the project as one commit. Git refuses this by itself if it would overwrite anything.
export async function land(folder, { base, head, message }) {
  const commit = await line(folder, ['commit-tree', `${head}^{tree}`, '-p', base, '-m', message]);
  await git(folder, ['merge', '-q', '--ff-only', '--no-verify', commit]);
  return commit;
}

export async function takeBack(folder, commit) {
  try {
    await git(folder, ['revert', '--no-edit', commit]);
  } catch {
    await git(folder, ['revert', '--abort']).catch(() => {});
    throw new HubError('undo_clash', 'Later changes touch the same lines, so this cannot be undone automatically. Nothing was changed.');
  }
  return line(folder, ['rev-parse', 'HEAD']);
}

// fs.rmSync cannot delete Git's read-only files on Windows, but this can. Links are removed, not followed.
export const removeFolder = (dir) => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });

export async function removeCopy(folder, { dir, branch }) {
  if (path.basename(path.dirname(dir)) !== 'worktrees') throw new Error(`Not a job folder: ${dir}`);
  await removeFolder(dir);
  await git(folder, ['worktree', 'prune']);
  await git(folder, ['branch', '-q', '-D', branch]).catch(() => {});
}
