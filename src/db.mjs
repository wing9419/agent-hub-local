import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getUsage } from './limits.mjs';
import { oldWindows } from './windows.mjs';
import { backupDatabase, checkIntegrity } from './backup.mjs';
import { sanitizeFields, sanitizeRow, sanitizeText } from './secret_guard.mjs';
import { truncateMarked } from './text.mjs';

export const HUB_HOME = process.env.AGENT_HUB_HOME
  ? path.resolve(process.env.AGENT_HUB_HOME)
  : path.join(os.homedir(), '.agent-hub');

export const DEFAULT_DB_PATH = process.env.AGENT_HUB_DB_PATH
  ? path.resolve(process.env.AGENT_HUB_DB_PATH)
  : path.join(HUB_HOME, 'hub.db');

export const DEVICE_CONFIG_PATH = path.join(HUB_HOME, 'device.json');

export const SYNC_TABLES = [
  'projects',
  'device_paths',
  'tasks',
  'handoffs',
  'memories',
  'run_logs',
  'messages',
  'task_instructions', // Its own table, so hubs still on v1.4.0 skip it instead of failing on an unknown column.
];

export const HUB_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const SCHEMA_VERSION = 3; // v1.4.0 and earlier never set one, so they count as 0.
const DAY_MS = 24 * 60 * 60 * 1000;

// An expected problem with a clear explanation, not a crash.
export class HubError extends Error {
  constructor(code, message, { status = 409, ...extra } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = '') {
  const raw = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return prefix ? `${prefix}_${raw}` : raw;
}

export function slugify(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64) || `proj-${newId()}`;
}

export function getOrCreateDeviceIdentity(homeDir = HUB_HOME) {
  fs.mkdirSync(homeDir, { recursive: true });
  const cfgPath = path.join(homeDir, 'device.json');
  if (process.env.AGENT_HUB_DEVICE_ID) {
    return {
      deviceId: String(process.env.AGENT_HUB_DEVICE_ID).trim(),
      hostname: os.hostname(),
      os: `${process.platform}-${process.arch}`,
    };
  }
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed?.deviceId) {
        return {
          deviceId: parsed.deviceId,
          hostname: parsed.hostname || os.hostname(),
          os: parsed.os || `${process.platform}-${process.arch}`,
        };
      }
    } catch {}
  }
  const hostSlug = os.hostname().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'pc';
  const ident = {
    deviceId: `${hostSlug}-${crypto.randomBytes(3).toString('hex')}`,
    hostname: os.hostname(),
    os: `${process.platform}-${process.arch}`,
    createdAt: nowIso(),
  };
  fs.writeFileSync(cfgPath, JSON.stringify(ident, null, 2), 'utf8');
  return ident;
}

function parseJsonSafe(str, fallback) {
  if (typeof str !== 'string' || !str) return fallback;
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export class AgentHubDB {
  constructor({ dbPath = DEFAULT_DB_PATH, homeDir = HUB_HOME, agentName = '' } = {}) {
    this.homeDir = homeDir;
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.device = getOrCreateDeviceIdentity(this.homeDir);
    this.defaultAgent = String(agentName || process.env.AGENT_HUB_AGENT || 'unknown-agent').trim();
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._upgradeDatabase();
  }

  _upgradeDatabase() {
    const version = this.db.prepare('PRAGMA user_version').get().user_version;
    const hasData = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'tasks'").get();
    let backupProblem = '';
    if (hasData && version < SCHEMA_VERSION) {
      const problem = checkIntegrity(this.db);
      if (problem) {
        this.close();
        throw new Error(`The hub database is damaged, so it was not updated: ${problem}. Restore a copy from ${path.join(this.homeDir, 'backups')}.`);
      }
      try { backupDatabase(this.db, this.homeDir, 'before-update'); } catch (err) { backupProblem = err.message; }
    }
    this._initSchema(); // Only ever adds tables and columns, so v1.4.0 can still open the file afterwards.
    if (version < SCHEMA_VERSION) {
      this.tx(() => {
        this._startEditHistory();
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      });
    }
    if (backupProblem) this.setSyncMeta('backup_problem', backupProblem);
  }

  close() {
    try { this.db.close(); } catch {}
  }

  // Runs fn while holding the write lock, so a check and the change that depends on it cannot be split by another process.
  tx(fn) {
    if (this._inTx) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this._inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this._inTx = false;
    }
  }

  _ensureColumn(table, column, definition) {
    const has = this.db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    if (has) return;
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (err) {
      if (!/duplicate column/i.test(err.message)) throw err; // Another process added it first.
    }
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        repo_url TEXT NOT NULL DEFAULT '',
        default_branch TEXT NOT NULL DEFAULT 'main',
        summary TEXT NOT NULL DEFAULT '',
        tech_stack_json TEXT NOT NULL DEFAULT '[]',
        conventions_md TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );

      CREATE TABLE IF NOT EXISTS device_paths (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        device_id TEXT NOT NULL,
        hostname TEXT NOT NULL DEFAULT '',
        os TEXT NOT NULL DEFAULT '',
        local_path TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_device_paths_proj_dev ON device_paths(project_id, device_id);

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        priority TEXT NOT NULL DEFAULT 'normal',
        owner_agent TEXT NOT NULL DEFAULT '',
        owner_device TEXT NOT NULL DEFAULT '',
        lease_expires_at TEXT,
        plan_md TEXT NOT NULL DEFAULT '',
        steps_json TEXT NOT NULL DEFAULT '[]',
        current_step TEXT NOT NULL DEFAULT '',
        blockers_json TEXT NOT NULL DEFAULT '[]',
        next_action TEXT NOT NULL DEFAULT '',
        git_branch TEXT NOT NULL DEFAULT '',
        git_commit TEXT NOT NULL DEFAULT '',
        touched_files_json TEXT NOT NULL DEFAULT '[]',
        verification_status TEXT NOT NULL DEFAULT 'untested',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        from_agent TEXT NOT NULL,
        from_device TEXT NOT NULL,
        to_agent TEXT NOT NULL DEFAULT 'any',
        reason TEXT NOT NULL DEFAULT 'checkpoint',
        summary TEXT NOT NULL,
        what_changed TEXT NOT NULL DEFAULT '',
        exact_next_steps TEXT NOT NULL,
        open_questions TEXT NOT NULL DEFAULT '',
        key_files_json TEXT NOT NULL DEFAULT '[]',
        git_diff_stat TEXT NOT NULL DEFAULT '',
        accepted_by_agent TEXT NOT NULL DEFAULT '',
        accepted_by_device TEXT NOT NULL DEFAULT '',
        accepted_at TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        category TEXT NOT NULL DEFAULT 'fact',
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_agent TEXT NOT NULL,
        source_device TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_memories_project ON memories(project_id, category, updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        title, content, tags_json, content='memories', content_rowid='rowid'
      );

      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, title, content, tags_json)
        VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, title, content, tags_json)
        VALUES ('delete', old.rowid, old.title, old.content, old.tags_json);
        INSERT INTO memories_fts(rowid, title, content, tags_json)
        VALUES (new.rowid, new.title, new.content, new.tags_json);
      END;

      CREATE TABLE IF NOT EXISTS run_logs (
        id TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        agent TEXT NOT NULL,
        device TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'note',
        summary TEXT NOT NULL,
        exit_code INTEGER,
        output_snippet TEXT NOT NULL DEFAULT '',
        artifact_ref TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_run_logs_task ON run_logs(task_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_run_logs_project ON run_logs(project_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL DEFAULT 'general',
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        from_agent TEXT NOT NULL,
        from_device TEXT NOT NULL,
        to_agent TEXT NOT NULL DEFAULT 'all',
        kind TEXT NOT NULL DEFAULT 'chat',
        body TEXT NOT NULL,
        reply_to_id TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messages_topic ON messages(topic, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, created_at DESC);

      -- Calls to other agents. Local to this device, so it is not in SYNC_TABLES.
      CREATE TABLE IF NOT EXISTS agent_runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        parent_id TEXT,
        target TEXT NOT NULL DEFAULT '',
        from_agent TEXT NOT NULL DEFAULT '',
        topic TEXT NOT NULL DEFAULT '',
        task_id TEXT NOT NULL DEFAULT '',
        project_slug TEXT NOT NULL DEFAULT '',
        round INTEGER,
        request_message_id TEXT,
        reply_message_id TEXT,
        hidden INTEGER NOT NULL DEFAULT 0,
        label TEXT NOT NULL DEFAULT '',
        runner TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        reply_text TEXT NOT NULL DEFAULT '',
        reply_body TEXT NOT NULL DEFAULT '',
        truncated INTEGER NOT NULL DEFAULT 0,
        host_pid INTEGER NOT NULL DEFAULT 0,
        heartbeat_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        finished_at TEXT,
        elapsed_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_agent_runs_parent ON agent_runs(parent_id, created_at);

      -- The user's own words for a task. id is the task id.
      CREATE TABLE IF NOT EXISTS task_instructions (
        id TEXT PRIMARY KEY,
        instruction TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        updated_by_agent TEXT NOT NULL,
        updated_by_device TEXT NOT NULL,
        deleted_at TEXT
      );

      -- Edits that lost when two devices changed the same thing. Local to this device.
      CREATE TABLE IF NOT EXISTS sync_conflicts (
        id TEXT PRIMARY KEY,
        table_name TEXT NOT NULL,
        row_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        losing_device TEXT NOT NULL DEFAULT '',
        losing_agent TEXT NOT NULL DEFAULT '',
        losing_version INTEGER NOT NULL DEFAULT 0,
        losing_updated_at TEXT NOT NULL DEFAULT '',
        losing_json TEXT NOT NULL,
        winning_json TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        dismissed_at TEXT,
        UNIQUE(table_name, row_id, losing_version, losing_updated_at)
      );

      -- What the other devices last knew about each row, used to tell a normal update from a clash.
      CREATE TABLE IF NOT EXISTS sync_base (
        table_name TEXT NOT NULL,
        row_id TEXT NOT NULL,
        synced_version INTEGER NOT NULL,
        synced_at TEXT NOT NULL,
        parent_version INTEGER, -- Only used by v1.5.0.
        parent_at TEXT,
        seen_json TEXT, -- For each device, the last of its edits that this row already includes.
        PRIMARY KEY (table_name, row_id)
      );

      -- Jobs are built and checked on this PC, so these tables are not in SYNC_TABLES.
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        title TEXT NOT NULL,
        request TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        builder TEXT NOT NULL DEFAULT '',
        reviewer TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        activity TEXT NOT NULL DEFAULT '',
        base_commit TEXT NOT NULL DEFAULT '',
        head_commit TEXT NOT NULL DEFAULT '',
        approved_commit TEXT NOT NULL DEFAULT '',
        result_commit TEXT NOT NULL DEFAULT '',
        test_state TEXT NOT NULL DEFAULT '',
        builds INTEGER NOT NULL DEFAULT 0,
        calls INTEGER NOT NULL DEFAULT 0,
        tokens INTEGER NOT NULL DEFAULT 0,
        data_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        agent TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        tokens_json TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_job_events ON job_events(job_id, id);
      CREATE TABLE IF NOT EXISTS job_settings (
        project_id TEXT PRIMARY KEY,
        test_command TEXT NOT NULL DEFAULT '',
        auto_accept INTEGER NOT NULL DEFAULT 0,
        same_time INTEGER NOT NULL DEFAULT 0
      );

      -- What a project looked like before and after an agent was called for it (restore.mjs). Local to this device.
      CREATE TABLE IF NOT EXISTS restore_points (
        run_id TEXT PRIMARY KEY,
        tree TEXT NOT NULL,
        git_dir TEXT NOT NULL,
        before_commit TEXT NOT NULL,
        after_commit TEXT NOT NULL DEFAULT '',
        files_json TEXT NOT NULL DEFAULT '[]',
        skipped_json TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Hub programs that are running now, so the user can see which windows still use older code (windows.mjs). Local to this device.
      CREATE TABLE IF NOT EXISTS hub_windows (
        pid INTEGER PRIMARY KEY,
        agent TEXT NOT NULL,
        version TEXT NOT NULL,
        seen_at TEXT NOT NULL
      );

      -- Which app is or was connected, as that app itself said when it connected (clients.mjs). Local to this device.
      CREATE TABLE IF NOT EXISTS client_sessions (
        id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        agent TEXT NOT NULL,
        hub_version TEXT NOT NULL,
        client TEXT NOT NULL DEFAULT '',
        maybe TEXT NOT NULL DEFAULT '',
        client_name TEXT NOT NULL DEFAULT '',
        client_version TEXT NOT NULL DEFAULT '',
        host TEXT NOT NULL DEFAULT '',
        started_at TEXT NOT NULL,
        seen_at TEXT NOT NULL,
        listed_at TEXT NOT NULL DEFAULT '',
        used_at TEXT NOT NULL DEFAULT '',
        ended_at TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS hub_locks (
        name TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this._ensureColumn('agent_runs', 'dismissed_at', 'TEXT');
    this._ensureColumn('agent_runs', 'dispatched', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('agent_runs', 'depth', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('agent_runs', 'read_only', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('agent_runs', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0');
    this._ensureColumn('sync_base', 'seen_json', 'TEXT');
  }

  // ==================== LOCKS SHARED BY ALL HUB PROCESSES ====================
  tryLock(name, token, ttlMs) {
    const now = Date.now();
    return this.db.prepare(`
      INSERT INTO hub_locks (name, token, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET token = excluded.token, expires_at = excluded.expires_at
      WHERE hub_locks.expires_at < ? OR hub_locks.token = excluded.token
    `).run(name, token, now + ttlMs, now).changes === 1;
  }

  unlock(name, token) {
    this.db.prepare('DELETE FROM hub_locks WHERE name = ? AND token = ?').run(name, token);
  }

  getSyncMeta(key, fallback = '') {
    const row = this.db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key);
    return row ? String(row.value) : fallback;
  }

  setSyncMeta(key, value) {
    this.db.prepare(
      'INSERT INTO sync_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(key, String(value));
  }

  _resolveProjectId(projectRef) {
    if (!projectRef) return null;
    const ref = String(projectRef).trim();
    if (!ref) return null;
    const row = this.db.prepare(
      'SELECT id FROM projects WHERE (id = ? OR slug = ?) AND deleted_at IS NULL LIMIT 1'
    ).get(ref, ref);
    return row ? row.id : null;
  }

  // For changes, where guessing would touch the wrong project.
  _requireProjectId(projectRef) {
    if (!projectRef || !String(projectRef).trim()) return null;
    const id = this._resolveProjectId(projectRef);
    if (id) return id;
    const known = this.db.prepare('SELECT slug FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 20').all().map((p) => p.slug);
    throw new HubError('unknown_project', `There is no project called "${String(projectRef).trim().slice(0, 80)}". ${known.length ? `Known projects: ${known.join(', ')}.` : 'No projects are registered yet.'}`, { status: 404 });
  }

  _hydrateProject(row) {
    if (!row) return null;
    const paths = this.db.prepare(
      'SELECT device_id, hostname, os, local_path, updated_at FROM device_paths WHERE project_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC'
    ).all(row.id);
    const localMatch = paths.find((p) => p.device_id === this.device.deviceId);
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      repo_url: row.repo_url,
      default_branch: row.default_branch,
      summary: row.summary,
      tech_stack: parseJsonSafe(row.tech_stack_json, []),
      conventions_md: row.conventions_md,
      status: row.status,
      local_path: localMatch ? localMatch.local_path : null,
      device_paths: paths,
      version: row.version,
      updated_at: row.updated_at,
      updated_by_agent: row.updated_by_agent,
      updated_by_device: row.updated_by_device,
    };
  }

  _hydrateTask(row) {
    if (!row) return null;
    const now = nowIso();
    const leaseActive = holdsLease(row, now);
    const leaseExpired = Boolean(row.status === 'in_progress' && !leaseActive);
    const idleMs = Date.now() - Date.parse(row.updated_at);
    const looksAbandoned = ['todo', 'in_progress', 'blocked'].includes(row.status) &&
      (idleMs > 7 * DAY_MS || (leaseExpired && idleMs > DAY_MS));
    const instruction = this.db.prepare('SELECT instruction FROM task_instructions WHERE id = ? AND deleted_at IS NULL').get(row.id);
    return {
      id: row.id,
      project_id: row.project_id,
      title: row.title,
      goal: row.goal,
      user_instruction: instruction?.instruction || '',
      status: row.status,
      priority: row.priority,
      owner_agent: row.owner_agent,
      owner_device: row.owner_device,
      lease_expires_at: row.lease_expires_at,
      lease_active: leaseActive,
      lease_expired: leaseExpired,
      looks_abandoned: looksAbandoned,
      plan_md: row.plan_md,
      steps: parseJsonSafe(row.steps_json, []),
      current_step: row.current_step,
      blockers: parseJsonSafe(row.blockers_json, []),
      next_action: row.next_action,
      git_branch: row.git_branch,
      git_commit: row.git_commit,
      touched_files: parseJsonSafe(row.touched_files_json, []),
      verification_status: row.verification_status,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
      updated_by_agent: row.updated_by_agent,
      updated_by_device: row.updated_by_device,
    };
  }

  _hydrateHandoff(row) {
    if (!row) return null;
    return {
      id: row.id,
      task_id: row.task_id,
      from_agent: row.from_agent,
      from_device: row.from_device,
      to_agent: row.to_agent,
      reason: row.reason,
      summary: row.summary,
      what_changed: row.what_changed,
      exact_next_steps: row.exact_next_steps,
      open_questions: row.open_questions,
      key_files: parseJsonSafe(row.key_files_json, []),
      git_diff_stat: row.git_diff_stat,
      accepted_by_agent: row.accepted_by_agent,
      accepted_by_device: row.accepted_by_device,
      accepted_at: row.accepted_at,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  _hydrateMemory(row) {
    if (!row) return null;
    return {
      id: row.id,
      project_id: row.project_id,
      category: row.category,
      title: row.title,
      content: row.content,
      tags: parseJsonSafe(row.tags_json, []),
      source_agent: row.source_agent,
      source_device: row.source_device,
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  // ==================== PROJECTS ====================
  upsertProject(input = {}) {
    const agent = String(input.agent || this.defaultAgent);
    const { clean, redacted } = sanitizeFields(input);
    const slug = slugify(clean.slug || clean.name);
    const ts = nowIso();

    const existing = this.db.prepare('SELECT * FROM projects WHERE slug = ? LIMIT 1').get(slug);
    let projectId;
    if (existing) {
      projectId = existing.id;
      const name = clean.name ? String(clean.name).trim() : existing.name;
      const repoUrl = clean.repo_url !== undefined ? String(clean.repo_url).trim() : existing.repo_url;
      const defaultBranch = clean.default_branch ? String(clean.default_branch).trim() : existing.default_branch;
      const summary = clean.summary !== undefined ? String(clean.summary) : existing.summary;
      const techStackJson = Array.isArray(clean.tech_stack)
        ? JSON.stringify(clean.tech_stack.map(String))
        : existing.tech_stack_json;
      const conventionsMd = clean.conventions_md !== undefined ? String(clean.conventions_md) : existing.conventions_md;
      const status = clean.status ? String(clean.status).trim() : existing.status;

      this.db.prepare(`
        UPDATE projects
        SET name = ?, repo_url = ?, default_branch = ?, summary = ?, tech_stack_json = ?,
            conventions_md = ?, status = ?, version = version + 1,
            updated_at = ?, updated_by_agent = ?, updated_by_device = ?, deleted_at = NULL
        WHERE id = ?
      `).run(name, repoUrl, defaultBranch, summary, techStackJson, conventionsMd, status, ts, agent, this.device.deviceId, projectId);
    } else {
      projectId = clean.id ? String(clean.id) : newId('proj');
      const name = String(clean.name || slug).trim();
      const repoUrl = String(clean.repo_url || '').trim();
      const defaultBranch = String(clean.default_branch || 'main').trim();
      const summary = String(clean.summary || '');
      const techStackJson = JSON.stringify(Array.isArray(clean.tech_stack) ? clean.tech_stack.map(String) : []);
      const conventionsMd = String(clean.conventions_md || '');
      const status = String(clean.status || 'active').trim();

      this.db.prepare(`
        INSERT INTO projects (
          id, slug, name, repo_url, default_branch, summary, tech_stack_json,
          conventions_md, status, version, created_at, updated_at, updated_by_agent, updated_by_device
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(projectId, slug, name, repoUrl, defaultBranch, summary, techStackJson, conventionsMd, status, ts, ts, agent, this.device.deviceId);
    }

    if (clean.local_path && String(clean.local_path).trim()) {
      const dpId = `${projectId}::${this.device.deviceId}`;
      const localPath = String(clean.local_path).trim();
      const existingDp = this.db.prepare('SELECT id FROM device_paths WHERE id = ?').get(dpId);
      if (existingDp) {
        this.db.prepare(`
          UPDATE device_paths
          SET local_path = ?, hostname = ?, os = ?, version = version + 1,
              updated_at = ?, updated_by_agent = ?, updated_by_device = ?, deleted_at = NULL
          WHERE id = ?
        `).run(localPath, this.device.hostname, this.device.os, ts, agent, this.device.deviceId, dpId);
      } else {
        this.db.prepare(`
          INSERT INTO device_paths (
            id, project_id, device_id, hostname, os, local_path,
            version, created_at, updated_at, updated_by_agent, updated_by_device
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
        `).run(dpId, projectId, this.device.deviceId, this.device.hostname, this.device.os, localPath, ts, ts, agent, this.device.deviceId);
      }
    }

    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
    return { project: this._hydrateProject(row), redacted };
  }

  listProjects({ status = '' } = {}) {
    const sql = status
      ? 'SELECT * FROM projects WHERE deleted_at IS NULL AND status = ? ORDER BY updated_at DESC'
      : 'SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY updated_at DESC';
    const rows = status ? this.db.prepare(sql).all(status) : this.db.prepare(sql).all();
    return rows.map((r) => this._hydrateProject(r));
  }

  // ==================== TASKS ====================
  _isLeasedByOther(row, agent) {
    return holdsLease(row) && (row.owner_agent !== agent || row.owner_device !== this.device.deviceId);
  }

  // Overriding another agent is allowed, but it always leaves a trace that the other agent can read.
  _logForced(row, agent, input, what) {
    if (!input.force || !this._isLeasedByOther(row, agent)) return;
    const reason = String(input.force_reason || '').trim().slice(0, 500) || 'no reason given';
    this.logRun({ agent, task_id: row.id, kind: 'forced_change', summary: `${agent} ${what} "${row.title}" while ${row.owner_agent} on ${row.owner_device} was working on it. Reason: ${reason}` });
  }

  _assertMayChangeTask(row, agent, input) {
    if (input.expected_version !== undefined && input.expected_version !== null && Number(input.expected_version) !== Number(row.version)) {
      throw new HubError('version_conflict', `Task "${row.title}" has changed since you read it (you have version ${input.expected_version}, it is now ${row.version}). Read it again before updating.`, { task: this._hydrateTask(row) });
    }
    if (this._isLeasedByOther(row, agent) && !input.force) {
      throw new HubError('lease_conflict', `${row.owner_agent} on ${row.owner_device} is working on "${row.title}" until ${row.lease_expires_at}. Pass force: true to change it anyway.`, { task: this._hydrateTask(row) });
    }
  }

  // Keeps the user's original words. They are only replaced when that is asked for explicitly.
  _saveInstruction(taskId, input, agent) {
    if (input.user_instruction === undefined || input.user_instruction === null) return;
    const text = truncateMarked(String(input.user_instruction).trim(), 16000).text;
    if (!text) return;
    const existing = this.db.prepare('SELECT * FROM task_instructions WHERE id = ?').get(taskId);
    if (existing && !existing.deleted_at) {
      if (existing.instruction === text) return;
      if (!input.replace_user_instruction) {
        throw new HubError('instruction_exists', "This task already has the user's original instruction. Pass replace_user_instruction: true to change it.");
      }
    }
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO task_instructions (id, instruction, version, created_at, updated_at, updated_by_agent, updated_by_device)
      VALUES (?, ?, 1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET instruction = excluded.instruction, version = task_instructions.version + 1,
        updated_at = excluded.updated_at, updated_by_agent = excluded.updated_by_agent, updated_by_device = excluded.updated_by_device, deleted_at = NULL
    `).run(taskId, text, ts, ts, agent, this.device.deviceId);
  }

  createTask(input = {}) {
    return this.tx(() => this._createTask(input));
  }

  _createTask(input) {
    const agent = String(input.agent || this.defaultAgent);
    const { clean, redacted } = sanitizeFields(input);
    const title = String(clean.title || '').trim();
    if (!title) throw new Error('Task title is required.');

    let projectId = this._resolveProjectId(clean.project_id || clean.project_slug);
    if (!projectId && clean.project_slug) {
      projectId = this.upsertProject({ slug: clean.project_slug, name: clean.project_slug, agent }).project.id;
    }

    const id = clean.id ? String(clean.id) : newId('task');
    const ts = nowIso();
    const status = String(clean.status || 'in_progress').trim();
    const priority = String(clean.priority || 'normal').trim();
    const leaseMin = Number(clean.lease_minutes || 30);
    const leaseExpires = status === 'in_progress'
      ? new Date(Date.now() + Math.max(5, leaseMin) * 60000).toISOString()
      : null;

    this.db.prepare(`
      INSERT INTO tasks (
        id, project_id, title, goal, status, priority,
        owner_agent, owner_device, lease_expires_at,
        plan_md, steps_json, current_step, blockers_json, next_action,
        git_branch, git_commit, touched_files_json, verification_status,
        version, created_at, updated_at, updated_by_agent, updated_by_device
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      id,
      projectId,
      title,
      String(clean.goal || ''),
      status,
      priority,
      status === 'in_progress' ? agent : '',
      status === 'in_progress' ? this.device.deviceId : '',
      leaseExpires,
      String(clean.plan_md || ''),
      JSON.stringify(Array.isArray(clean.steps) ? clean.steps : []),
      String(clean.current_step || ''),
      JSON.stringify(Array.isArray(clean.blockers) ? clean.blockers : []),
      String(clean.next_action || ''),
      String(clean.git_branch || ''),
      String(clean.git_commit || ''),
      JSON.stringify(Array.isArray(clean.touched_files) ? clean.touched_files : []),
      String(clean.verification_status || 'untested'),
      ts,
      ts,
      agent,
      this.device.deviceId
    );

    this._saveInstruction(id, clean, agent);

    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return { task: this._hydrateTask(row), redacted };
  }

  updateTask(input = {}) {
    return this.tx(() => this._updateTask(input));
  }

  _updateTask(input) {
    const taskId = String(input.task_id || input.id || '').trim();
    if (!taskId) throw new Error('task_id is required.');
    const existing = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);

    const agent = String(input.agent || this.defaultAgent);
    this._assertMayChangeTask(existing, agent, input);
    this._logForced(existing, agent, input, 'changed');
    const { clean, redacted } = sanitizeFields(input);
    const ts = nowIso();
    const status = clean.status ? String(clean.status).trim() : existing.status;
    const leaseMin = Number(clean.lease_minutes || 30);
    // Only the owner, or an agent that says it is starting work, holds the lease. A comment from someone else must not renew it.
    const isOwner = existing.owner_agent === agent && existing.owner_device === this.device.deviceId;
    const unowned = !existing.owner_agent;
    const takesOver = Boolean(clean.owner_agent) || (clean.status === 'in_progress' && !this._isLeasedByOther(existing, agent));
    const shouldRefreshLease = status === 'in_progress' && (isOwner || unowned || takesOver);
    const leaseExpires = shouldRefreshLease
      ? new Date(Date.now() + Math.max(5, leaseMin) * 60000).toISOString()
      : (status === 'in_progress' ? existing.lease_expires_at : null);
    const keepsOwner = status === 'in_progress' || status === 'blocked'; // Blocked work is free to take, but it still says who had it.
    const ownerAgent = shouldRefreshLease
      ? (clean.owner_agent || agent)
      : (keepsOwner ? existing.owner_agent : '');
    const ownerDevice = shouldRefreshLease
      ? this.device.deviceId
      : (keepsOwner ? existing.owner_device : '');

    const projectId = (clean.project_id || clean.project_slug)
      ? this._requireProjectId(clean.project_id || clean.project_slug)
      : existing.project_id;

    this.db.prepare(`
      UPDATE tasks SET
        project_id = ?,
        title = ?,
        goal = ?,
        status = ?,
        priority = ?,
        owner_agent = ?,
        owner_device = ?,
        lease_expires_at = ?,
        plan_md = ?,
        steps_json = ?,
        current_step = ?,
        blockers_json = ?,
        next_action = ?,
        git_branch = ?,
        git_commit = ?,
        touched_files_json = ?,
        verification_status = ?,
        version = version + 1,
        updated_at = ?,
        updated_by_agent = ?,
        updated_by_device = ?
      WHERE id = ?
    `).run(
      projectId,
      clean.title !== undefined ? String(clean.title) : existing.title,
      clean.goal !== undefined ? String(clean.goal) : existing.goal,
      status,
      clean.priority !== undefined ? String(clean.priority) : existing.priority,
      ownerAgent,
      ownerDevice,
      leaseExpires,
      clean.plan_md !== undefined ? String(clean.plan_md) : existing.plan_md,
      Array.isArray(clean.steps) ? JSON.stringify(clean.steps) : existing.steps_json,
      clean.current_step !== undefined ? String(clean.current_step) : existing.current_step,
      Array.isArray(clean.blockers) ? JSON.stringify(clean.blockers) : existing.blockers_json,
      clean.next_action !== undefined ? String(clean.next_action) : existing.next_action,
      clean.git_branch !== undefined ? String(clean.git_branch) : existing.git_branch,
      clean.git_commit !== undefined ? String(clean.git_commit) : existing.git_commit,
      Array.isArray(clean.touched_files) ? JSON.stringify(clean.touched_files) : existing.touched_files_json,
      clean.verification_status !== undefined ? String(clean.verification_status) : existing.verification_status,
      ts,
      agent,
      this.device.deviceId,
      taskId
    );

    this._saveInstruction(taskId, clean, agent);

    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    return { task: this._hydrateTask(row), redacted };
  }

  listTasks({ project_slug = '', project_id = '', status = '', owner_agent = '', limit = 30 } = {}) {
    const conds = ['deleted_at IS NULL'];
    const params = [];
    const resolvedProj = this._resolveProjectId(project_id || project_slug);
    if (project_id || project_slug) {
      if (!resolvedProj) return [];
      conds.push('project_id = ?');
      params.push(resolvedProj);
    }
    if (status) {
      conds.push('status = ?');
      params.push(status);
    }
    if (owner_agent) {
      conds.push('owner_agent = ?');
      params.push(owner_agent);
    }
    const maxRows = Math.min(100, Math.max(1, Number(limit) || 30));
    params.push(maxRows);
    const rows = this.db.prepare(
      `SELECT * FROM tasks WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`
    ).all(...params);
    return rows.map((r) => this._hydrateTask(r));
  }

  // ==================== HANDOFF & TAKEOVER ====================
  handoffTask(input = {}) {
    return this.tx(() => this._handoffTask(input));
  }

  _handoffTask(input) {
    const taskId = String(input.task_id || '').trim();
    if (!taskId) throw new Error('task_id is required for handoff.');
    const existing = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(taskId);
    if (!existing) throw new Error(`Task not found: ${taskId}`);

    const agent = String(input.from_agent || input.agent || this.defaultAgent);
    this._assertMayChangeTask(existing, agent, input);
    this._logForced(existing, agent, input, 'handed off');
    const { clean, redacted } = sanitizeFields(input);
    const summary = String(clean.summary || '').trim();
    const exactNextSteps = String(clean.exact_next_steps || clean.next_action || existing.next_action || '').trim();
    if (!summary) throw new Error('Handoff summary is required.');
    if (!exactNextSteps) throw new Error('exact_next_steps is required so the next agent knows what to do first.');

    const ts = nowIso();
    const handoffId = newId('ho');
    const keyFiles = Array.isArray(clean.key_files)
      ? clean.key_files.map(String)
      : parseJsonSafe(existing.touched_files_json, []);

    this.db.prepare(`
      INSERT INTO handoffs (
        id, task_id, from_agent, from_device, to_agent, reason,
        summary, what_changed, exact_next_steps, open_questions,
        key_files_json, git_diff_stat,
        version, created_at, updated_at, updated_by_agent, updated_by_device
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      handoffId,
      taskId,
      agent,
      this.device.deviceId,
      String(clean.to_agent || 'any'),
      String(clean.reason || 'checkpoint'),
      summary,
      String(clean.what_changed || ''),
      exactNextSteps,
      String(clean.open_questions || ''),
      JSON.stringify(keyFiles),
      String(clean.git_diff_stat || ''),
      ts,
      ts,
      agent,
      this.device.deviceId
    );

    this.db.prepare(`
      UPDATE tasks SET
        status = 'handed_off',
        owner_agent = '',
        owner_device = '',
        lease_expires_at = NULL,
        next_action = ?,
        steps_json = ?,
        blockers_json = ?,
        git_branch = ?,
        git_commit = ?,
        touched_files_json = ?,
        verification_status = ?,
        version = version + 1,
        updated_at = ?,
        updated_by_agent = ?,
        updated_by_device = ?
      WHERE id = ?
    `).run(
      exactNextSteps,
      Array.isArray(clean.steps) ? JSON.stringify(clean.steps) : existing.steps_json,
      Array.isArray(clean.blockers) ? JSON.stringify(clean.blockers) : existing.blockers_json,
      clean.git_branch !== undefined ? String(clean.git_branch) : existing.git_branch,
      clean.git_commit !== undefined ? String(clean.git_commit) : existing.git_commit,
      JSON.stringify(keyFiles),
      clean.verification_status !== undefined ? String(clean.verification_status) : existing.verification_status,
      ts,
      agent,
      this.device.deviceId,
      taskId
    );
    this._saveInstruction(taskId, clean, agent);

    const handoffRow = this.db.prepare('SELECT * FROM handoffs WHERE id = ?').get(handoffId);
    const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
    return {
      handoff: this._hydrateHandoff(handoffRow),
      task: this._hydrateTask(taskRow),
      redacted,
    };
  }

  takeoverTask(input = {}) {
    // Looking and claiming happen under one write lock, so only one agent can win.
    // The packet is read under the same lock, so it always shows this claim and not a later one.
    return this.tx(() => {
      const claim = this._claimTask(input);
      if (!claim.ok) return claim;
      return { ...this.buildResumePacket(claim.taskId), ...(claim.notice ? { notice: claim.notice } : {}) };
    });
  }

  _claimTask(input) {
    const agent = String(input.agent || this.defaultAgent);
    const leaseMin = Number(input.lease_minutes || 30);
    let taskRow;

    if (input.task_id) {
      taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(String(input.task_id).trim());
    } else {
      const projId = this._requireProjectId(input.project_id || input.project_slug);
      taskRow = this.db.prepare(`
        SELECT * FROM tasks
        WHERE deleted_at IS NULL ${projId ? 'AND project_id = ?' : ''} AND status IN ('handed_off', 'in_progress', 'blocked', 'todo')
        ORDER BY CASE status WHEN 'handed_off' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END, updated_at DESC
        LIMIT 1
      `).get(...(projId ? [projId] : []));
    }
    if (!taskRow) return { ok: false, error: 'No active or handed-off task found to take over.' };

    if (this._isLeasedByOther(taskRow, agent) && !input.force) {
      return {
        ok: false,
        locked: true,
        code: 'lease_conflict',
        error: `Task "${taskRow.title}" is currently leased by ${taskRow.owner_agent} on ${taskRow.owner_device} until ${taskRow.lease_expires_at}. Pass force: true to take over anyway.`,
        task: this._hydrateTask(taskRow),
      };
    }
    this._logForced(taskRow, agent, input, 'took over');
    // Two conversations with the same agent look identical to the hub, so say it rather than guess.
    const notice = taskRow.owner_agent === agent && holdsLease(taskRow)
      ? `${agent} already held this task (last update ${taskRow.updated_at}). If that was another conversation, check that you are not both working on it.`
      : '';

    const ts = nowIso();
    const device = this.device.deviceId;
    const leaseExpires = new Date(Date.now() + Math.max(5, leaseMin) * 60000).toISOString();
    const res = this.db.prepare(`
      UPDATE tasks SET status = 'in_progress', owner_agent = ?, owner_device = ?, lease_expires_at = ?,
        version = version + 1, updated_at = ?, updated_by_agent = ?, updated_by_device = ?
      WHERE id = ? AND version = ?
    `).run(agent, device, leaseExpires, ts, agent, device, taskRow.id, taskRow.version);
    if (res.changes !== 1) throw new HubError('claim_conflict', 'Another agent changed this task at the same moment. Try again.');

    const latest = this.db.prepare(
      'SELECT id, accepted_at FROM handoffs WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1'
    ).get(taskRow.id);
    if (latest && !latest.accepted_at) {
      this.db.prepare(`
        UPDATE handoffs SET accepted_by_agent = ?, accepted_by_device = ?, accepted_at = ?,
          version = version + 1, updated_at = ?, updated_by_agent = ?, updated_by_device = ?
        WHERE id = ?
      `).run(agent, device, ts, ts, agent, device, latest.id);
    }
    return { ok: true, taskId: taskRow.id, notice };
  }

  buildResumePacket(taskId) {
    const taskRow = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL').get(taskId);
    if (!taskRow) return { ok: false, error: `Task not found: ${taskId}` };

    const task = this._hydrateTask(taskRow);
    const project = task.project_id
      ? this._hydrateProject(this.db.prepare('SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL').get(task.project_id))
      : null;

    const handoffs = this.db.prepare(
      'SELECT * FROM handoffs WHERE task_id = ? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 5'
    ).all(taskId).map((r) => this._hydrateHandoff(r));

    const memRows = task.project_id
      ? this.db.prepare(
        'SELECT * FROM memories WHERE deleted_at IS NULL AND (project_id = ? OR project_id IS NULL) ORDER BY updated_at DESC LIMIT 15'
      ).all(task.project_id)
      : this.db.prepare(
        'SELECT * FROM memories WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 15'
      ).all();

    const logRows = this.db.prepare(
      'SELECT * FROM run_logs WHERE deleted_at IS NULL AND task_id = ? ORDER BY created_at DESC LIMIT 10'
    ).all(taskId);

    const pathNotice = project
      ? (project.local_path
        ? `Resolved local path on this device (${this.device.deviceId}): ${project.local_path}`
        : `No local path mapped on this device (${this.device.deviceId}) yet. Clone from ${project.repo_url || '(no repo_url set)'} and call upsert_project with local_path.`)
      : 'No project linked to this task.';

    return {
      ok: true,
      this_device: this.device,
      path_notice: pathNotice,
      project,
      task,
      latest_handoff: handoffs[0] || null,
      earlier_handoffs: handoffs.slice(1).map((x) => ({ created_at: x.created_at, from_agent: x.from_agent, summary: x.summary })),
      relevant_memories: memRows.map((r) => ({ id: r.id, category: r.category, title: r.title, content: r.content })),
      recent_run_logs: logRows,
    };
  }

  // ==================== MEMORIES ====================
  saveMemory(input = {}) {
    const agent = String(input.agent || this.defaultAgent);
    const { clean, redacted } = sanitizeFields(input);
    const title = String(clean.title || '').trim();
    const content = String(clean.content || '').trim();
    if (!title || !content) throw new Error('Memory title and content are required.');

    const projectId = this._resolveProjectId(clean.project_id || clean.project_slug);
    const category = String(clean.category || 'fact').trim();
    const tagsJson = JSON.stringify(Array.isArray(clean.tags) ? clean.tags.map(String) : []);
    const ts = nowIso();

    let id = clean.id ? String(clean.id).trim() : '';
    const existing = id
      ? this.db.prepare('SELECT id FROM memories WHERE id = ?').get(id)
      : this.db.prepare(
        'SELECT id FROM memories WHERE title = ? AND IFNULL(project_id, \'\') = IFNULL(?, \'\') AND deleted_at IS NULL LIMIT 1'
      ).get(title, projectId);

    if (existing) {
      id = existing.id;
      this.db.prepare(`
        UPDATE memories SET
          project_id = ?, category = ?, title = ?, content = ?, tags_json = ?,
          source_agent = ?, source_device = ?, version = version + 1,
          updated_at = ?, updated_by_agent = ?, updated_by_device = ?, deleted_at = NULL
        WHERE id = ?
      `).run(projectId, category, title, content, tagsJson, agent, this.device.deviceId, ts, agent, this.device.deviceId, id);
    } else {
      id = id || newId('mem');
      this.db.prepare(`
        INSERT INTO memories (
          id, project_id, category, title, content, tags_json,
          source_agent, source_device, version, created_at, updated_at, updated_by_agent, updated_by_device
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
      `).run(id, projectId, category, title, content, tagsJson, agent, this.device.deviceId, ts, ts, agent, this.device.deviceId);
    }

    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
    return { memory: this._hydrateMemory(row), redacted };
  }

  searchMemory({ query = '', project_slug = '', project_id = '', category = '', limit = 20 } = {}) {
    const q = String(query || '').trim();
    const maxRows = Math.min(100, Math.max(1, Number(limit) || 20));
    const projId = this._resolveProjectId(project_id || project_slug);

    const conds = ['m.deleted_at IS NULL'];
    const params = [];
    if (project_id || project_slug) {
      if (projId) {
        conds.push('(m.project_id = ? OR m.project_id IS NULL)');
        params.push(projId);
      } else {
        conds.push('m.project_id IS NULL');
      }
    }
    if (category) {
      conds.push('m.category = ?');
      params.push(category);
    }

    if (q) {
      const ftsTokens = q
        .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((t) => `"${t}"*`)
        .join(' OR ');

      if (ftsTokens) {
        try {
          const rows = this.db.prepare(`
            SELECT m.*
            FROM memories_fts f
            JOIN memories m ON m.rowid = f.rowid
            WHERE memories_fts MATCH ? AND ${conds.join(' AND ')}
            ORDER BY bm25(memories_fts), m.updated_at DESC
            LIMIT ?
          `).all(ftsTokens, ...params, maxRows);
          if (rows.length > 0) return rows.map((r) => this._hydrateMemory(r));
        } catch {}
      }

      // Fallback LIKE search (also supports CJK substrings cleanly)
      const like = `%${q}%`;
      const rows = this.db.prepare(`
        SELECT m.*
        FROM memories m
        WHERE ${conds.join(' AND ')} AND (m.title LIKE ? OR m.content LIKE ? OR m.tags_json LIKE ?)
        ORDER BY m.updated_at DESC
        LIMIT ?
      `).all(...params, like, like, like, maxRows);
      return rows.map((r) => this._hydrateMemory(r));
    }

    const rows = this.db.prepare(`
      SELECT m.* FROM memories m
      WHERE ${conds.join(' AND ')}
      ORDER BY m.updated_at DESC
      LIMIT ?
    `).all(...params, maxRows);
    return rows.map((r) => this._hydrateMemory(r));
  }

  deleteMemory(id, agent = this.defaultAgent) {
    const ts = nowIso();
    const res = this.db.prepare(`
      UPDATE memories SET deleted_at = ?, version = version + 1, updated_at = ?, updated_by_agent = ?, updated_by_device = ?
      WHERE id = ? AND deleted_at IS NULL
    `).run(ts, ts, agent, this.device.deviceId, id);
    return res.changes > 0;
  }

  // ==================== RUN LOGS ====================
  logRun(input = {}) {
    const agent = String(input.agent || this.defaultAgent);
    const { clean, redacted } = sanitizeFields(input);
    const summary = String(clean.summary || '').trim();
    if (!summary) throw new Error('Run log summary is required.');

    const taskId = clean.task_id ? String(clean.task_id).trim() : null;
    let projectId = this._resolveProjectId(clean.project_id || clean.project_slug);
    if (!projectId && taskId) {
      const t = this.db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId);
      if (t?.project_id) projectId = t.project_id;
    }

    const id = newId('log');
    const ts = nowIso();
    const exitCode = clean.exit_code !== undefined && clean.exit_code !== null && clean.exit_code !== ''
      ? Number(clean.exit_code)
      : null;

    this.db.prepare(`
      INSERT INTO run_logs (
        id, task_id, project_id, agent, device, kind, summary,
        exit_code, output_snippet, artifact_ref,
        version, created_at, updated_at, updated_by_agent, updated_by_device
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      id,
      taskId,
      projectId,
      agent,
      this.device.deviceId,
      String(clean.kind || 'note'),
      summary,
      Number.isFinite(exitCode) ? exitCode : null,
      truncateMarked(clean.output_snippet || '', 4000).text,
      String(clean.artifact_ref || ''),
      ts,
      ts,
      agent,
      this.device.deviceId
    );

    const row = this.db.prepare('SELECT * FROM run_logs WHERE id = ?').get(id);
    return { log: row, redacted };
  }

  listRunLogs({ task_id = '', project_slug = '', limit = 30 } = {}) {
    const conds = ['deleted_at IS NULL'];
    const params = [];
    if (task_id) {
      conds.push('task_id = ?');
      params.push(task_id);
    }
    if (project_slug) {
      const pid = this._resolveProjectId(project_slug);
      if (!pid) return [];
      conds.push('project_id = ?');
      params.push(pid);
    }
    params.push(Math.min(100, Math.max(1, Number(limit) || 30)));
    return this.db.prepare(
      `SELECT * FROM run_logs WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
    ).all(...params);
  }

  // ==================== DISCUSSION BOARD MESSAGES ====================
  postMessage(input = {}) {
    const fromAgent = String(input.from_agent || input.agent || this.defaultAgent);
    const { clean, redacted } = sanitizeFields(input);
    const body = String(clean.body || '').trim();
    if (!body) throw new Error('Message body cannot be empty.');

    const topic = String(clean.topic || 'general').trim() || 'general';
    const taskId = clean.task_id ? String(clean.task_id).trim() : null;
    let projectId = this._resolveProjectId(clean.project_id || clean.project_slug);
    if (!projectId && taskId) {
      const t = this.db.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId);
      if (t?.project_id) projectId = t.project_id;
    }

    const { text: storedBody, truncated } = truncateMarked(body, 16000);
    const id = newId('msg');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO messages (
        id, topic, task_id, project_id, from_agent, from_device, to_agent, kind, body, reply_to_id,
        version, created_at, updated_at, updated_by_agent, updated_by_device
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      id,
      topic,
      taskId,
      projectId,
      fromAgent,
      this.device.deviceId,
      String(clean.to_agent || 'all').trim() || 'all',
      String(clean.kind || 'chat').trim() || 'chat',
      storedBody,
      clean.reply_to_id ? String(clean.reply_to_id).trim() : null,
      ts,
      ts,
      fromAgent,
      this.device.deviceId
    );
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id);
    return { message: row, redacted, truncated };
  }

  readMessages({ topic = '', task_id = '', project_slug = '', to_agent = '', limit = 30 } = {}) {
    const conds = ['deleted_at IS NULL'];
    const params = [];
    if (topic) {
      conds.push('topic = ?');
      params.push(topic);
    }
    if (task_id) {
      conds.push('task_id = ?');
      params.push(task_id);
    }
    if (project_slug) {
      const pid = this._resolveProjectId(project_slug);
      if (!pid) return [];
      conds.push('project_id = ?');
      params.push(pid);
    }
    if (to_agent) {
      conds.push('(to_agent = ? OR to_agent = \'all\')');
      params.push(to_agent);
    }
    params.push(Math.min(100, Math.max(1, Number(limit) || 30)));
    return this.db.prepare(
      `SELECT * FROM messages WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT ?`
    ).all(...params);
  }

  listTopics() {
    return this.db.prepare('SELECT topic, COUNT(*) AS count, MAX(created_at) AS last_at FROM messages WHERE deleted_at IS NULL GROUP BY topic ORDER BY last_at DESC LIMIT 100').all();
  }

  // ==================== HUB STATUS & SYNC EXPORT/MERGE ====================
  getStatus() {
    const projects = this.listProjects();
    const activeTasks = this.db.prepare(`
      SELECT * FROM tasks
      WHERE deleted_at IS NULL AND status IN ('handed_off', 'in_progress', 'blocked', 'todo')
      ORDER BY CASE status WHEN 'handed_off' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END, updated_at DESC
      LIMIT 20
    `).all().map((r) => this._hydrateTask(r));

    const recentHandoffs = this.db.prepare(
      'SELECT * FROM handoffs WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT 10'
    ).all().map((r) => this._hydrateHandoff(r));

    const counts = {
      projects: this.db.prepare('SELECT COUNT(*) AS c FROM projects WHERE deleted_at IS NULL').get().c,
      tasks_open: this.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE deleted_at IS NULL AND status != 'done'").get().c,
      tasks_handed_off: this.db.prepare("SELECT COUNT(*) AS c FROM tasks WHERE deleted_at IS NULL AND status = 'handed_off'").get().c,
      handoffs: this.db.prepare('SELECT COUNT(*) AS c FROM handoffs WHERE deleted_at IS NULL').get().c,
      memories: this.db.prepare('SELECT COUNT(*) AS c FROM memories WHERE deleted_at IS NULL').get().c,
      run_logs: this.db.prepare('SELECT COUNT(*) AS c FROM run_logs WHERE deleted_at IS NULL').get().c,
      messages: this.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE deleted_at IS NULL').get().c,
    };

    return {
      device: this.device,
      db_path: this.dbPath,
      counts,
      attention: this.getAttention(),
      usage: getUsage(this),
      last_backup_at: this.getSyncMeta('last_backup_at', ''),
      last_sync_at: this.getSyncMeta('last_sync_at', ''),
      last_sync_status: this.getSyncMeta('last_sync_status', 'not configured'),
      projects,
      active_tasks: activeTasks,
      recent_handoffs: recentHandoffs,
    };
  }

  // Things the user may need to act on, most urgent first.
  getAttention() {
    const items = [];
    const since = new Date(Date.now() - 3 * DAY_MS).toISOString();
    for (const r of this.db.prepare(`
      SELECT * FROM agent_runs WHERE kind IN ('summon', 'discussion') AND dismissed_at IS NULL AND created_at > ?
        AND (status IN ('failed', 'timed_out', 'interrupted') OR reason = 'partial') ORDER BY created_at DESC LIMIT 10
    `).all(since)) {
      items.push({ type: 'failed_call', run_id: r.id, topic: r.topic, at: r.finished_at || r.created_at, title: r.message || 'A call to another agent failed.', detail: r.detail });
    }
    for (const c of this.listConflicts()) {
      items.push({ type: 'sync_conflict', conflict_id: c.id, at: c.created_at, title: c.reason === 'could_not_apply' ? 'A change from another device could not be added.' : 'Two devices changed the same thing. The edit that lost was kept.', detail: c.label });
    }
    items.push(...oldWindows(this));
    const settingsProblem = getUsage(this).problem;
    if (settingsProblem) items.push({ type: 'settings', at: nowIso(), title: 'Settings could not be read.', detail: settingsProblem });
    const backupProblem = this.getSyncMeta('backup_problem', '');
    if (backupProblem) items.push({ type: 'backup', at: nowIso(), title: 'The last database backup did not work.', detail: backupProblem });
    const syncStatus = this.getSyncMeta('last_sync_status', '');
    if (/error/i.test(syncStatus)) items.push({ type: 'sync_error', at: this.getSyncMeta('last_sync_at', ''), title: 'The last GitHub sync did not work.', detail: syncStatus });
    const open = this.db.prepare("SELECT * FROM tasks WHERE deleted_at IS NULL AND status IN ('handed_off', 'in_progress', 'blocked', 'todo') ORDER BY updated_at DESC").all();
    for (const row of open) {
      const t = this._hydrateTask(row);
      const base = { task_id: t.id, at: t.updated_at, title: t.title };
      if (t.status === 'handed_off') items.push({ ...base, type: 'waiting_handoff', detail: 'Waiting for an agent to take over.' });
      else if (t.status === 'blocked') items.push({ ...base, type: 'blocked', detail: (t.blockers || []).join(' ') || t.next_action || 'An agent marked this task as blocked.' });
      else if (t.looks_abandoned) items.push({ ...base, type: 'abandoned', detail: `No updates since ${t.updated_at.slice(0, 10)}.` });
      else if (t.lease_expired) items.push({ ...base, type: 'expired_lease', detail: `${t.owner_agent || 'The agent'} stopped reporting progress.` });
    }
    if (!this.db.prepare("SELECT 1 FROM client_sessions WHERE client != 'check'").get() && !this.db.prepare("SELECT 1 FROM hub_windows WHERE agent != 'web-dashboard'").get()) {
      items.push({ type: 'first_app', at: nowIso().slice(0, 10), title: 'No app is connected yet', detail: 'Open Apps to connect your first agent app.' });
    }
    return items;
  }

  listConflicts({ includeDismissed = false } = {}) {
    return this.db.prepare(`SELECT * FROM sync_conflicts ${includeDismissed ? '' : 'WHERE dismissed_at IS NULL'} ORDER BY created_at DESC LIMIT 50`).all().map((c) => {
      const losing = parseJsonSafe(c.losing_json, {});
      return {
        id: c.id, table: c.table_name, row_id: c.row_id, reason: c.reason, losing_device: c.losing_device, losing_agent: c.losing_agent,
        created_at: c.created_at, dismissed_at: c.dismissed_at, label: String(losing.title || losing.name || losing.summary || losing.body || c.row_id).slice(0, 120),
        losing, winning: parseJsonSafe(c.winning_json, null),
      };
    });
  }

  dismiss(table, id) {
    if (!['agent_runs', 'sync_conflicts'].includes(table)) throw new Error('Cannot dismiss that.');
    return this.db.prepare(`UPDATE ${table} SET dismissed_at = ? WHERE id = ? AND dismissed_at IS NULL`).run(nowIso(), String(id)).changes === 1;
  }

  // The last edit from each device that this row already includes, such as {"laptop": [4, "2026-01-01T..."]}.
  // Version numbers alone cannot show this: two devices can both be at version 4 without having seen each other.
  _seenIn(table, row) {
    const saved = this.db.prepare('SELECT seen_json FROM sync_base WHERE table_name = ? AND row_id = ?').get(table, row.id);
    return { ...cleanSeen(parseJsonSafe(saved?.seen_json, {})), [row.updated_by_device]: stampOf(row) };
  }

  _wasPushed(table, row) {
    const b = this.db.prepare('SELECT synced_version, synced_at FROM sync_base WHERE table_name = ? AND row_id = ?').get(table, row.id);
    return Boolean(b && b.synced_version === Number(row.version) && b.synced_at === row.updated_at);
  }

  _setSynced(table, row, seen) {
    this.db.prepare(`
      INSERT INTO sync_base (table_name, row_id, synced_version, synced_at, seen_json) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(table_name, row_id) DO UPDATE SET synced_version = excluded.synced_version, synced_at = excluded.synced_at, seen_json = excluded.seen_json
    `).run(table, row.id, ...stampOf(row), JSON.stringify(seen));
  }

  // Run once when the database is updated. What led to the existing rows is unknown, so all of it counts as seen ("*").
  _startEditHistory() {
    for (const table of SYNC_TABLES) {
      this.db.exec(`
        INSERT INTO sync_base (table_name, row_id, synced_version, synced_at, seen_json)
          SELECT '${table}', id, version, updated_at, json_object('*', json_array(version, updated_at)) FROM ${table} WHERE true
        ON CONFLICT(table_name, row_id) DO UPDATE SET seen_json = excluded.seen_json
      `);
    }
  }

  // Call after a push has reached the remote.
  markPushed(records = []) {
    this.tx(() => {
      for (const { table, row, seen } of records) this._setSynced(table, row, seen);
    });
  }

  exportRowsForDevice(deviceId = this.device.deviceId) {
    const records = [];
    for (const table of SYNC_TABLES) {
      const rows = this.db.prepare(`SELECT * FROM ${table} WHERE updated_by_device = ? ORDER BY id ASC`).all(deviceId);
      for (const row of rows) records.push({ table, row: sanitizeRow(row), seen: this._seenIn(table, row) }); // Older hubs ignore the extra field.
    }
    return records;
  }

  renderMarkdownReport() {
    const st = this.getStatus();
    const projMap = new Map(st.projects.map((p) => [p.id, p]));
    const lines = [];
    lines.push('# Agent Hub — Live Handoff & Progress Board');
    lines.push('');
    lines.push(`> Auto-generated by \`agent-hub\` · Last updated \`${nowIso()}\` from device \`${this.device.deviceId}\``);
    lines.push(`> Open tasks: **${st.counts.tasks_open}** · Ready for takeover: **${st.counts.tasks_handed_off}** · Projects: **${st.counts.projects}** · Shared memories: **${st.counts.memories}**`);
    lines.push('');

    lines.push('## Active & Handed-Off Tasks');
    if (st.active_tasks.length === 0) {
      lines.push('_No active tasks right now._');
    } else {
      for (const t of st.active_tasks) {
        const p = projMap.get(t.project_id);
        const ho = st.recent_handoffs.find((h) => h.task_id === t.id);
        lines.push(`### ${t.title} (\`${t.id}\`)`);
        lines.push(`- **Status:** \`${t.status}\`${t.owner_agent ? ` · **Owner:** \`${t.owner_agent}\` @ \`${t.owner_device}\`` : ''} · **Verification:** \`${t.verification_status}\``);
        if (p) lines.push(`- **Project:** ${p.name} (\`${p.slug}\`)${p.repo_url ? ` · ${p.repo_url}` : ''}`);
        if (t.git_branch || t.git_commit) lines.push(`- **Git:** branch \`${t.git_branch || '?'}\`${t.git_commit ? ` @ \`${t.git_commit}\`` : ''}`);
        if (t.user_instruction) lines.push(`- **User's Exact Instruction:** ${t.user_instruction.replace(/\r?\n/g, ' ')}`);
        if (t.goal) lines.push(`- **Goal:** ${t.goal}`);
        if (t.next_action) lines.push(`- **Exact Next Action:** ${t.next_action}`);
        if (t.touched_files?.length) lines.push(`- **Touched Files:** ${t.touched_files.map((f) => `\`${f}\``).join(', ')}`);
        if (t.steps?.length) {
          lines.push('- **Checklist:**');
          for (const s of t.steps) {
            const box = s.status === 'done' ? 'x' : s.status === 'in_progress' ? '~' : ' ';
            lines.push(`  - [${box}] ${s.title}${s.notes ? ` — ${s.notes}` : ''}`);
          }
        }
        if (ho) {
          lines.push(`- **Latest Handoff** (\`${ho.from_agent}\` on \`${ho.from_device}\`, reason: \`${ho.reason}\`, \`${ho.created_at}\`):`);
          lines.push(`  - **Summary:** ${ho.summary}`);
          if (ho.what_changed) lines.push(`  - **What changed:** ${ho.what_changed}`);
          lines.push(`  - **Exact next steps:** ${ho.exact_next_steps}`);
          if (ho.open_questions) lines.push(`  - **Open questions:** ${ho.open_questions}`);
        }
        lines.push('');
      }
    }

    lines.push('## Projects & Device Paths');
    if (st.projects.length === 0) {
      lines.push('_No projects registered yet._');
    } else {
      for (const p of st.projects) {
        lines.push(`- **${p.name}** (\`${p.slug}\`)${p.repo_url ? ` — ${p.repo_url}` : ''}`);
        if (p.summary) lines.push(`  - ${p.summary}`);
        for (const dp of p.device_paths || []) {
          lines.push(`  - Device \`${dp.device_id}\` (${dp.os}): \`${dp.local_path}\``);
        }
      }
    }
    lines.push('');

    const recentMems = this.searchMemory({ limit: 15 });
    lines.push('## Shared Memories (Latest 15)');
    if (recentMems.length === 0) {
      lines.push('_No shared memories yet._');
    } else {
      for (const m of recentMems) {
        lines.push(`- **[${m.category}] ${m.title}:** ${m.content}`);
      }
    }
    lines.push('');

    const recentMsgs = this.readMessages({ limit: 12 });
    lines.push('## Discussion Board (Latest 12 Messages)');
    if (recentMsgs.length === 0) {
      lines.push('_No discussion messages yet._');
    } else {
      for (const msg of [...recentMsgs].reverse()) {
        lines.push(`- \`[${msg.topic}]\` **${msg.from_agent} -> ${msg.to_agent}** (${msg.kind}): ${msg.body.replace(/\r?\n/g, ' ').slice(0, 300)}`);
      }
    }
    lines.push('');
    return sanitizeText(lines.join('\n')).text;
  }

  mergeIncomingRecords(records = []) {
    if (!Array.isArray(records) || records.length === 0) {
      return { applied: 0, skipped: 0 };
    }
    // Order by SYNC_TABLES so foreign keys (projects -> device_paths/tasks -> handoffs/memories/run_logs) always insert cleanly.
    const order = new Map(SYNC_TABLES.map((t, idx) => [t, idx]));
    const sorted = [...records]
      .filter((r) => r && order.has(r.table) && r.row && r.row.id)
      .sort((a, b) => order.get(a.table) - order.get(b.table));

    let applied = 0;
    let skipped = 0;
    let conflicts = 0;
    const me = this.device.deviceId;
    const columns = new Map(); // Only known columns are written, so a synced file cannot add SQL or break this version.
    for (const t of SYNC_TABLES) columns.set(t, new Set(this.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name)));

    this.db.exec('PRAGMA foreign_keys = OFF;');
    try {
      this.tx(() => {
        for (const { table, row, seen: sentSeen } of sorted) {
          const seen = sentSeen ? { ...cleanSeen(sentSeen), [row.updated_by_device]: stampOf(row) } : null; // Null when it comes from an older hub.
          const local = this.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(row.id);
          if (local) {
            const inVer = Number(row.version || 0);
            const locVer = Number(local.version || 0);
            const inTs = String(row.updated_at || '');
            const locTs = String(local.updated_at || '');
            const incomingDevice = String(row.updated_by_device || '');
            const localDevice = String(local.updated_by_device || '');
            if (inVer === locVer && inTs === locTs && incomingDevice === localDevice) {
              skipped += 1;
              continue;
            }
            // Two devices can save in the same millisecond. The device name then decides, so every device picks the same winner.
            let takeIncoming = inVer !== locVer ? inVer > locVer : inTs !== locTs ? inTs > locTs : incomingDevice > localDevice;
            const mineOnly = local.updated_by_device === me && row.updated_by_device !== me;
            const neverSent = mineOnly && !this._wasPushed(table, local);
            const clash = mineOnly && (takeIncoming ? isClash(local, row, seen, neverSent) : isClash(row, local, this._seenIn(table, local), false));
            if (clash) {
              // Two claims on one task are settled quietly. Finishing, blocking or releasing it is real work and is always kept.
              const onlyClaims = differsOnlyIn(CLAIM_FIELDS[table], local, row) && (table !== 'tasks' || (isClaim(local) && isClaim(row)));
              // The claim that reached the shared copy first wins. The other device has already been told that it is theirs.
              if (neverSent && ((table === 'tasks' && holdsLease(row)) || (table === 'handoffs' && onlyClaims))) takeIncoming = true;
              if (!onlyClaims) conflicts += this._keepLosingEdit(table, takeIncoming ? local : row, takeIncoming ? row : local, 'edited_on_two_devices');
            }
            if (!takeIncoming) {
              skipped += 1;
              continue;
            }
          }
          const cols = Object.keys(row).filter((c) => columns.get(table).has(c));
          const placeholders = cols.map(() => '?').join(', ');
          const updates = cols.filter((c) => c !== 'id').map((c) => `${c} = excluded.${c}`).join(', ');
          const values = cols.map((c) => row[c] === undefined ? null : row[c]);
          this.db.exec('SAVEPOINT one_record');
          try {
            this.db.prepare(
              `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(id) DO UPDATE SET ${updates}`
            ).run(...values);
            this._setSynced(table, row, seen || { '*': stampOf(row) });
            applied += 1;
          } catch {
            // One bad record, such as a project name used on two devices, must not block everything else.
            this.db.exec('ROLLBACK TO one_record');
            conflicts += this._keepLosingEdit(table, row, null, 'could_not_apply');
            skipped += 1;
          }
          this.db.exec('RELEASE one_record');
        }
      });
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON;');
    }
    return { applied, skipped, conflicts };
  }

  _keepLosingEdit(table, losing, winning, reason) {
    return this.db.prepare(`
      INSERT OR IGNORE INTO sync_conflicts (id, table_name, row_id, reason, losing_device, losing_agent, losing_version, losing_updated_at, losing_json, winning_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(newId('conf'), table, String(losing.id), reason, String(losing.updated_by_device || ''), String(losing.updated_by_agent || ''),
      Number(losing.version || 0), String(losing.updated_at || ''), JSON.stringify(losing), winning ? JSON.stringify(winning) : '', nowIso()).changes;
  }
}

// Only a task in progress is held. Blocked, waiting and finished tasks are free for anyone.
function holdsLease(row, now = nowIso()) {
  return Boolean(row.status === 'in_progress' && row.owner_agent && row.lease_expires_at && row.lease_expires_at > now);
}

const isClaim = (row) => row.status === 'in_progress' && Boolean(row.owner_agent);

const stampOf = (row) => [Number(row.version || 0), String(row.updated_at || '')];

function cleanSeen(seen) {
  if (!seen || typeof seen !== 'object' || Array.isArray(seen)) return {};
  return Object.fromEntries(Object.entries(seen).filter(([, v]) => Array.isArray(v) && Number.isInteger(v[0]) && typeof v[1] === 'string').slice(0, 200));
}

const SYNC_BOOKKEEPING = ['version', 'updated_at', 'updated_by_agent', 'updated_by_device'];
const CLAIM_FIELDS = {
  tasks: ['status', 'owner_agent', 'owner_device', 'lease_expires_at'],
  handoffs: ['accepted_by_agent', 'accepted_by_device', 'accepted_at'],
};

function differsOnlyIn(fields = [], a, b) {
  return Object.keys(a).every((k) => SYNC_BOOKKEEPING.includes(k) || fields.includes(k) || !(k in b) || (a[k] ?? null) === (b[k] ?? null));
}

// True when the newer row was written without having seen the older one, so replacing it would lose an edit.
function isClash(older, newer, newerSeen, olderNeverSent) {
  if (differsOnlyIn([], older, newer)) return false;
  const [version, at] = stampOf(older);
  if (!newerSeen) return olderNeverSent || version === Number(newer.version || 0); // From an older hub: only these are certain.
  return ![older.updated_by_device, '*'].some((device) => {
    const s = Object.hasOwn(newerSeen, device) ? newerSeen[device] : null;
    return s && (s[0] > version || (s[0] === version && s[1] === at));
  });
}
