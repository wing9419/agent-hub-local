import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { backupDatabase, backupIfDue } from '../src/backup.mjs';
import { AgentHubDB } from '../src/db.mjs';
import { sanitizeDeep, sanitizeFields, sanitizeText } from '../src/secret_guard.mjs';
import { removeDir, tempDir } from './helpers/util.mjs';

const open = (home) => new AgentHubDB({ homeDir: home, dbPath: path.join(home, 'hub.db'), agentName: 'tester' });

const H = '[REDACTED_SECRET]';

// The filter is a safety net. Add a case here only if real use showed it, and only if one short rule covers it.
test('passwords and keys written in common ways are hidden', () => {
  for (const line of [
    'password: «hunter2»', 'Password = «Tr0ub4dor&3»', 'the password is «hunter2».', '"password": "«opensesame»"', "password='«open the door»'", '**Password:** «zebra77Q»', 'Use password: `«Zebra-9981»` here',
    'DB_PASSWORD=«s3cr3t!x» npm start', 'OPENAI_API_KEY=«abc123def456»', 'client_secret: «alpha-beta-1234»', 'tool --password «hunter22» -v', 'tool --api-key="«abc123xy»"', '["--token", "«abc123xy»", "-v"]', 'パスワード：«himitsu99»', 'password: «sunflower»', 'password: «$ecret99!x»', 'password: "«[x7!k»"',
    'postgres://sam:«topsecret»@db.local/x', 'Authorization: Bearer «abc123def456ghi»', 'Server=db;Password=«abc123xy»;Port=1', 'https://x.y/?api_key=«abc123xy»&page=2', '| password | «abc123xy» |', '<password>«abc123xy»</password>',
    '<add key="DbPassword" value="«abc123xy»" />', '- name: DB_PASSWORD\n  value: «abc123xy»', "localStorage.setItem('token', '«abc123xy»')", 'curl -u sam:«abc123xy» https://x.y', 'mysql -u root -p«abc123xy» db', 'https://discord.com/api/webhooks/«123/abcDEF»',
    '«AIz' + 'aSyD12345678901234567890123456789012»', '«ghp' + '_abcdefghijklmnopqrstuvwxyz0123456789»', '«sk-' + 'proj-abcdefghijklmnop1234567890»',
  ]) {
    const clean = line.replace(/«.*?»/g, H);
    const out = sanitizeText(line.replace(/[«»]/g, ''));
    assert.equal(out.text, clean);
    assert.ok(out.redacted.length > 0, line);
    assert.equal(sanitizeText(clean).text, clean, 'cleaning twice changes nothing');
  }
  const key = ['-----BEGIN PRIVATE KEY-----', 'abc', '-----END PRIVATE KEY-----', 'after'].join('\n');
  assert.equal(sanitizeText(key, { keepLines: true }).text.split('\n')[3], 'after');
  const cutOff = `-----BEGIN PRIVATE KEY-----\n${'MIIabc12'.repeat(8)}\n${'MIIabc12'.repeat(8)}`;
  assert.equal(sanitizeText(cutOff).text, H);
  // A key with its own password has header lines with dashes in them.
  const locked = ['-----BEGIN RSA PRIVATE KEY-----', 'DEK-Info: AES-128-CBC,AB12', '', 'MIIabc', '-----END RSA PRIVATE KEY-----'].join('\n');
  assert.equal(sanitizeText(`${locked}\nafter`).text, `${H}\nafter`);
});

test('a field named like a secret is hidden whatever it holds', () => {
  assert.deepEqual(sanitizeDeep({ client_secret: 'a b', apiKey: 'x', password: 1234, db_password: '$ecret99', passwords: ['one', 'two'], extra: { accessToken: 'short', note: 'fine' } }),
    { client_secret: H, apiKey: H, password: H, db_password: H, passwords: [H, H], extra: { accessToken: H, note: 'fine' } });
  const harmless = { password: '', token: null, secret: true, api_key: '<your key>', access_token: '${TOKEN}', max_tokens: 500, tokens_used: 12, secretary: 'Ann', password_hint: 'pet', token_count: 5 };
  assert.deepEqual(sanitizeFields(harmless).clean, harmless);
});

test('normal notes and code about passwords and tokens are left alone', () => {
  for (const text of [
    'Password: required', 'The password is required.', 'token: task_0123456789ab', 'tokens: 12000', 'max_tokens=4096', 'Codex is out of tokens until 21:20', 'secret: keep the ending quiet', 'tests pass: 57 of 57', 'Player pass: level 5 unlocks',
    'password: string;', 'const password = config.password;', 'user.password = await hash(input.password)', 'const token = req.headers.authorization;', 'if (!token) return res.status(401).end();', 'if (API_KEY == expected1) return;', 'password: hash(input, salt)',
    'API_KEY=<your key>', 'API_TOKEN=$API_TOKEN', 'password: "${DB_PASS}"', 'token: ${{ secrets.GITHUB_TOKEN }}', 'password: ********', 'Use --token instead of --password', 'The labels "password:" and "token:" are "special" here.', 'The password is SHA256-hashed',
    'commit 785d9a1 passes', 'http://127.0.0.1:8790/api/tasks', 'npm_package_dev_optional', 'docker run mysql -p3306:3306', 'PWD=/home/sam/project',
    'An empty setting such as API_KEY= no longer hides the next word.', 'The file starts with -----BEGIN PRIVATE KEY----- and then we read the rest.',
  ]) assert.equal(sanitizeText(text).text, text);
});

test('very long lines do not slow the hub down', () => {
  for (const text of ['token: "x" , '.repeat(40000), 'a_'.repeat(100000), 'password: "'.repeat(30000), '`password:` '.repeat(30000),
    '"password": `'.repeat(30000), '"password": "'.repeat(30000), '\\'.repeat(200000), '"a'.repeat(100000), 'A'.repeat(200000), '"password": ['.repeat(20000), '"password": [\n\n'.repeat(20000), 'A_TOKEN=x '.repeat(20000), 'a-'.repeat(100000), 'a.b'.repeat(70000), `password: a${'\\'.repeat(200000)}(`, "A_TOKEN='".repeat(20000), 'A_TOKEN=x\n'.repeat(20000), 'Cookie: a="b"; '.repeat(12000), '"DB_PASSWORD=\'\'\'x '.repeat(9000), JSON.stringify(Array.from({ length: 9000 }, (_, n) => ({ id: n, name: 'item ' + n }))), '{"a":['.repeat(30000), '{"a":1,'.repeat(20000), '[1,'.repeat(50000), 'curl '.repeat(40000), '{"name":"password","a":'.repeat(8000), '{ "name":"password" '.repeat(8000), '<a b="'.repeat(30000), 'curl -u a:b '.repeat(15000), 'mysql '.repeat(30000), 'name: '.repeat(30000), `name: a${' '.repeat(200000)}`, 'login a '.repeat(25000), '<password>'.repeat(20000), 'password | '.repeat(20000), '*'.repeat(200000), 'Cookie: a='.repeat(20000), '"password": """'.repeat(20000), '\\"password'.repeat(20000), '"password":"' + '\\'.repeat(200000)]) {
    const t0 = performance.now();
    sanitizeText(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 1500, `${text.slice(0, 12)}: ${Math.round(ms)} ms for ${text.length} characters`);
  }
});

// A rule that can read the same text in two ways gets twice as slow with each letter, so 60 underscores after "Password:" once froze the hub.
test('repeated text of any kind does not freeze the hub', () => {
  const pieces = ['_', 'a_', 'a.', 'a-', 'a', 'A', '1', 'aA1', '$', '$_', '%', '*', '/', '\\', '\\"', '|', ',', 'a,', ';', 'a;', ':', '<', 'a<', '>', '(', 'a(', ')', '[', ']', '{', '}', '"', "'", '`', '=', 'a=', ' ', 'a ', '\n', '\t', "'a', ", '"--token", "a b", '];
  for (const start of ['', 'Password: ', 'password=a', 'The password is ', 'token: ', '--password ', '"password": "', "['tool', '--password', ", 'https://x:', 'DB_PASSWORD=', 'Cookie: a=']) {
    for (const piece of pieces) {
      for (const end of ['', '1', '(']) {
        for (const length of [60, 2000]) {
          const t0 = performance.now();
          sanitizeText(start + piece.repeat(length / piece.length) + end);
          const ms = performance.now() - t0;
          assert.ok(ms < 1000, `${JSON.stringify(start + piece)} repeated to ${length} letters: ${Math.round(ms)} ms`);
        }
      }
    }
  }
});

test('secrets are hidden in every stored field and in everything that is synced', () => {
  const home = tempDir();
  const hub = open(home);
  const S = 'password: Zebra-9981';
  try {
    hub.upsertProject({ slug: 'p', name: 'P', summary: S, tech_stack: [S], conventions_md: S });
    const { task, redacted } = hub.createTask({
      title: 'T', project_slug: 'p', steps: [{ title: S, status: 'done', notes: S }], blockers: [S], touched_files: [S], git_branch: S,
      user_instruction: `use ${S}`, agent: 'codex',
    });
    assert.deepEqual(redacted, ['Password or key']);
    hub.updateTask({ task_id: task.id, blockers: [S, 'ok'], agent: 'codex' });
    hub.handoffTask({ task_id: task.id, summary: S, exact_next_steps: S, key_files: [S], open_questions: S, agent: 'codex' });
    hub.saveMemory({ title: 'm', content: S, tags: [S] });
    hub.logRun({ summary: S, output_snippet: S });
    hub.postMessage({ body: S, topic: S });
    // Text saved by an older hub, before these rules existed.
    hub.db.prepare('UPDATE messages SET body = ?').run(`old ${S}`);
    hub.db.prepare('UPDATE tasks SET blockers_json = ?').run(JSON.stringify([S]));
    const rows = hub.exportRowsForDevice();
    assert.ok(rows.length >= 7);
    assert.ok(!JSON.stringify(rows).includes('Zebra'), JSON.stringify(rows.filter((r) => JSON.stringify(r).includes('Zebra'))));
    for (const r of rows) for (const [k, v] of Object.entries(r.row)) if (k.endsWith('_json')) JSON.parse(v);
    assert.ok(!hub.renderMarkdownReport().includes('Zebra'));
    assert.equal(rows.find((r) => r.table === 'tasks').row.id, task.id);
    assert.deepEqual(sanitizeDeep({ config: { password: 'plainword', note: 'fine' } }), { config: { password: '[REDACTED_SECRET]', note: 'fine' } });
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('backups are complete, checked and rotated, and other files are left alone', () => {
  const home = tempDir();
  const hub = open(home);
  const dir = path.join(home, 'backups');
  try {
    hub.saveMemory({ title: 'keep', content: 'me' });
    const file = backupIfDue(hub);
    const copy = new DatabaseSync(file, { readOnly: true });
    assert.equal(copy.prepare('SELECT title FROM memories').get().title, 'keep');
    copy.close();
    assert.equal(backupIfDue(hub), '', 'once a day is enough');
    fs.writeFileSync(path.join(dir, 'hub-before-upgrade-v1.4.0.db'), 'mine');
    for (let i = 10; i < 20; i += 1) fs.writeFileSync(path.join(dir, `hub-202001${i}-000000-1-daily.db`), 'old');
    backupDatabase(hub.db, home, 'daily');
    const left = fs.readdirSync(dir);
    assert.equal(left.filter((f) => f.endsWith('-daily.db')).length, 7);
    assert.ok(left.includes('hub-before-upgrade-v1.4.0.db'));
    assert.ok(!left.some((f) => f.endsWith('.partial')));
  } finally {
    hub.close();
    removeDir(home);
  }
});

test('an old database is backed up before it is updated, and a damaged one is not touched', async () => {
  const home = tempDir();
  const dbPath = path.join(home, 'hub.db');
  try {
    const old = new AgentHubDB({ homeDir: home, dbPath, agentName: 'codex' });
    for (let i = 0; i < 300; i += 1) old.postMessage({ body: `message ${i} ${'x'.repeat(500)}` });
    old.db.exec('DROP TABLE agent_runs; PRAGMA user_version = 0; PRAGMA wal_checkpoint(TRUNCATE)'); // As in an older version.
    old.close();

    const damaged = path.join(home, 'damaged.db');
    const bytes = fs.readFileSync(dbPath);
    bytes.fill(0x5a, Math.floor(bytes.length / 2), Math.floor(bytes.length / 2) + 20000);
    fs.writeFileSync(damaged, bytes);
    assert.throws(() => new AgentHubDB({ homeDir: home, dbPath: damaged }), /damaged/);
    assert.ok(fs.readFileSync(damaged).equals(bytes), 'the damaged file is left as it was');

    open(home).close();
    const saved = fs.readdirSync(path.join(home, 'backups')).filter((f) => f.endsWith('-before-update.db'));
    assert.equal(saved.length, 1);
    const copy = new DatabaseSync(path.join(home, 'backups', saved[0]), { readOnly: true });
    assert.equal(copy.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 300);
    assert.equal(copy.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'agent_runs'").get().c, 0, 'taken before the update');
    copy.close();
    open(home).close();
    assert.equal(fs.readdirSync(path.join(home, 'backups')).length, 1, 'only once');
  } finally {
    removeDir(home);
  }
});
