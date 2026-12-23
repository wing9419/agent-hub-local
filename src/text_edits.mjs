import fs from 'node:fs';
import path from 'node:path';
import { PRIVATE_NAME } from './attach.mjs';

// Editing by text: the agent answers with exact edits and the hub makes them, only inside the job folder.
// It works for any agent that can write text, so nobody is left out because its own editing does not work on this PC.
export const EDIT_FORMAT = `Answer with your edits in exactly this form, one block for each edit:
<<<<<<< path/inside/project.js
the exact lines to replace, copied from the file (nothing here means a new file)
=======
the new lines (nothing here deletes the old lines)
>>>>>>>
The lines to replace must appear exactly once in the file. After the blocks, write one or two sentences about what you changed.`;

const BLOCK = /^<<<<<<< (.+)\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>>[^\n]*$/gm;

function safeTarget(root, name) {
  const full = path.resolve(root, name);
  const rel = path.relative(root, full);
  const parts = rel.split(path.sep);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || parts.some((p) => /^\.git$/i.test(p) || p.includes(':'))) throw new Error(`Edits must stay inside the project: ${name}`);
  if (PRIVATE_NAME.test(parts.at(-1))) throw new Error(`This kind of file may hold secrets, so it is not edited: ${name}`);
  // A link inside the project could point somewhere else, so the nearest existing folder is checked by its real place.
  let near = full;
  if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`This is a link, so it is not edited: ${name}`);
  while (!fs.existsSync(near)) near = path.dirname(near);
  const real = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(near));
  if (real.startsWith('..') || path.isAbsolute(real)) throw new Error(`Edits must stay inside the project: ${name}`);
  return { full, rel: parts.join('/') };
}

// Checks every edit before writing any of them, so a bad answer changes nothing. Returns the files it changed.
export function applyTextEdits(folder, reply) {
  const root = path.resolve(folder);
  const files = new Map();
  const answer = String(reply).replace(/\r\n/g, '\n');
  const blocks = [...answer.matchAll(BLOCK)];
  if (blocks.length !== (answer.match(/^<<<<<<< /gm) || []).length) throw new Error('One of the edits was not complete, so none of them were made.');
  for (const [, name, before, after] of blocks) {
    const { full, rel } = safeTarget(root, name.trim().replace(/^[`"']|[`"']$/g, ''));
    const known = files.get(full) || (fs.existsSync(full) ? { text: fs.readFileSync(full, 'utf8') } : { text: null });
    const crlf = known.crlf ?? /\r\n/.test(known.text || '');
    const text = (known.text ?? '').replace(/\r\n/g, '\n');
    if (!before && known.text !== null && text) throw new Error(`${rel} already exists, so the lines to replace are needed.`);
    if (before && text.split(before).length !== 2) throw new Error(`The lines to replace were found ${text.split(before).length - 1} times in ${rel}, not once.`);
    files.set(full, { rel, crlf, text: before ? text.replace(before, () => after) : after });
  }
  if (!files.size) throw new Error('The answer had no edits in the expected form.');
  for (const [full, f] of files) {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, f.crlf ? f.text.replace(/\n/g, '\r\n') : f.text);
  }
  return [...files.values()].map((f) => f.rel);
}
