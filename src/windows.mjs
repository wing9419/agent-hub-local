import fs from 'node:fs';

// An app keeps running the hub code it started with. After an update, every window that was open before still follows the old rules until it is restarted.
export const installedVersion = () => { try { return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return ''; } };
export const startedVersion = installedVersion();
const started = startedVersion;
export const BEAT_MS = 60000;

export function reportWindow(hub) {
  const save = () => {
    try {
      hub.db.prepare('DELETE FROM hub_windows WHERE seen_at < ?').run(new Date(Date.now() - 86400000).toISOString());
      hub.db.prepare('INSERT OR REPLACE INTO hub_windows (pid, agent, version, seen_at) VALUES (?, ?, ?, ?)').run(process.pid, hub.defaultAgent, started, new Date().toISOString());
    } catch {}
  };
  save();
  setInterval(save, BEAT_MS).unref();
  process.on('exit', () => { try { hub.db.prepare('DELETE FROM hub_windows WHERE pid = ?').run(process.pid); } catch {} });
}

export function oldCodeNotice() {
  const now = installedVersion();
  return now && now !== started ? `Agent Hub was updated to ${now}, but this window still runs ${started} and follows its rules. Tell the user to restart this app.` : '';
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

export function oldWindows(hub) {
  const now = installedVersion();
  const since = new Date(Date.now() - 3 * BEAT_MS).toISOString();
  const rows = hub.db.prepare('SELECT * FROM hub_windows WHERE version != ? AND seen_at > ? ORDER BY agent, seen_at').all(now, since).filter((w) => alive(w.pid));
  const byAgent = Map.groupBy(rows, (w) => w.agent);
  // The name of the app says more than the agent name, because two apps can share one agent name.
  const app = (pid) => hub.db.prepare('SELECT client FROM client_sessions WHERE pid = ? ORDER BY started_at DESC').get(pid)?.client || '';
  return [...byAgent].map(([agent, list]) => ({ type: 'old_window', agent, clients: [...new Set(list.map((w) => app(w.pid)).filter(Boolean))], count: list.length, at: list.at(-1).seen_at, version: list[0].version, installed: now }));
}
