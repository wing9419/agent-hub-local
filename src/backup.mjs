import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const KEEP = { daily: 7, 'before-update': 3 };
const DAY_MS = 24 * 60 * 60 * 1000;

export function checkIntegrity(db) {
  try {
    const rows = db.prepare('PRAGMA integrity_check').all().map((r) => String(Object.values(r)[0]));
    return rows.length === 1 && rows[0] === 'ok' ? '' : rows.slice(0, 3).join('; ');
  } catch (err) {
    return err.message; // Badly damaged files make the check itself fail.
  }
}

// VACUUM INTO makes a complete, consistent copy even while other processes are writing.
export function backupDatabase(db, homeDir, kind = 'daily') {
  const dir = path.join(homeDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const file = path.join(dir, `hub-${stamp}-${process.pid}-${kind}.db`);
  const partial = `${file}.partial`;
  try {
    db.prepare('VACUUM INTO ?').run(partial);
    const copy = new DatabaseSync(partial, { readOnly: true });
    let problem;
    try { problem = checkIntegrity(copy); } finally { copy.close(); }
    if (problem) throw new Error(`The backup did not pass its check: ${problem}`);
    fs.renameSync(partial, file);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  // Only removes files this function made. Anything else in the folder is left alone.
  const mine = fs.readdirSync(dir).filter((f) => new RegExp(`^hub-\\d{8}-\\d{6}-\\d+-${kind}\\.db$`).test(f)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - KEEP[kind]))) fs.rmSync(path.join(dir, old), { force: true });
  return file;
}

export function backupIfDue(hub) {
  const last = Date.parse(hub.getSyncMeta('last_backup_at', '')) || 0;
  if (Date.now() - last < DAY_MS) return '';
  const token = `backup-${process.pid}`;
  if (!hub.tryLock('backup', token, 60000)) return '';
  try {
    if (Date.now() - (Date.parse(hub.getSyncMeta('last_backup_at', '')) || 0) < DAY_MS) return ''; // Done meanwhile.
    const file = backupDatabase(hub.db, hub.homeDir, 'daily');
    hub.setSyncMeta('last_backup_at', new Date().toISOString());
    hub.setSyncMeta('backup_problem', '');
    return file;
  } catch (err) {
    hub.setSyncMeta('backup_problem', err.message);
    return '';
  } finally {
    hub.unlock('backup', token);
  }
}

export function startDailyBackups(hub) {
  backupIfDue(hub);
  setInterval(() => { try { backupIfDue(hub); } catch {} }, 60 * 60 * 1000).unref();
}
