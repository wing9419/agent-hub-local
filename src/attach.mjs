import fs from 'node:fs';
import path from 'node:path';
import { HubError } from './db.mjs';
import { sanitizeText } from './secret_guard.mjs';

// Some agents cannot open files when they are woken, so the caller can send the files that matter along with the question.
const MAX_FILES = 20;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const PRIVATE_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519).*|credentials(?:\..*)?|.*\.(?:pem|key|pfx|p12|kdbx|db|sqlite3?))$/i;

const refuse = (message) => { throw new HubError('bad_file', message, { status: 400 }); };

// Reads "src/a.mjs" or "src/a.mjs:10-80", only from inside the folder the agent will work in.
export function readAttachments(files, folder, { hasProject = true } = {}) {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files) || files.some((f) => typeof f !== 'string' || !f.trim())) refuse('files must be a list of paths such as "src/app.js" or "src/app.js:10-80".');
  if (files.length === 0) return [];
  if (files.length > MAX_FILES) refuse(`At most ${MAX_FILES} files can be attached.`);
  if (!hasProject) refuse('Give a project_slug or cwd so the hub knows which folder the files are in.');
  const root = fs.realpathSync.native(folder);
  return files.map((spec) => {
    const [, name, from, to] = spec.trim().match(/^(.*?)(?::(\d+)(?:-(\d+))?)?$/);
    let full = '';
    try { full = fs.realpathSync.native(path.resolve(root, name)); } catch { refuse(`File not found: ${name}`); }
    const rel = path.relative(root, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) refuse(`Only files inside the project folder can be attached: ${name}`);
    const parts = rel.split(path.sep);
    if (parts.includes('.git') || PRIVATE_NAME.test(parts.at(-1))) refuse(`This kind of file may hold secrets, so it is not sent: ${name}`);
    const stat = fs.statSync(full);
    if (!stat.isFile()) refuse(`Not a file: ${name}`);
    if (stat.size > MAX_FILE_BYTES) refuse(`This file is too large to attach: ${name}`);
    const raw = fs.readFileSync(full);
    if (raw.includes(0)) refuse(`Only text files can be attached: ${name}`);
    const lines = sanitizeText(raw.toString('utf8'), { keepLines: true }).text.split(/\r?\n/);
    const first = from ? Math.max(1, Number(from)) : 1;
    const last = Math.min(lines.length, to ? Number(to) : from ? first : lines.length);
    if (first > last) refuse(`${name} has ${lines.length} lines, so lines ${from}${to ? `-${to}` : ''} cannot be attached.`);
    const shown = parts.join('/');
    return { label: from ? `${shown}:${first}-${last}` : shown, text: lines.slice(first - 1, last).map((l, i) => `${first + i}| ${l}`).join('\n') };
  });
}
