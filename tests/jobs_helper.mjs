import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentHubDB } from '../src/db.mjs';
import { removeFolder } from '../src/worktree.mjs';
import { createJob, getJob, JobRunner, setJobSettings } from '../src/jobs.mjs';

export const sh = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
export const NODE = `"${process.execPath}"`;
export const TOKENS = { fresh: 1000, cached: 500, out: 100 };
export const BUG = 'export const add = (a, b) => a - b;\n';
export const GOOD = 'export const add = (a, b) => a + b;\n';
export const write = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };

// A stand-in agent: `build` and `review` get the call and return the answer. Building and reviewing correctly is the default.
export function standIn(name, { build, review, edits = 'direct' } = {}) {
  const seen = [];
  return {
    name, edits, seen,
    async ask(call) {
      seen.push(call);
      if (call.signal.aborted) throw Object.assign(new Error('stopped'), { kind: 'cancelled' });
      const fn = call.role === 'build' ? build || (({ cwd }) => { write(cwd, 'src/add.mjs', GOOD); return 'Fixed.'; }) : review || (() => 'Looks right.\nVERDICT: APPROVE');
      const res = await fn(call, seen.filter((c) => c.role === call.role).length);
      return typeof res === 'string' ? { text: res, session: `${name}-1`, tokens: TOKENS } : { session: `${name}-1`, tokens: TOKENS, ...res };
    },
  };
}

export async function lab(fn, { agents = { ann: standIn('Ann'), bob: standIn('Bob') }, trial = true, tests = true, limits = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-jobs-')));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify(limits));
  write(project, 'src/add.mjs', BUG);
  write(project, 'test.mjs', "import { add } from './src/add.mjs';\nif (add(2, 3) !== 5) { console.error('AssertionError: expected 5, actual ' + add(2, 3)); process.exit(1); }\n");
  write(project, 'package.json', '{}\n');
  sh(project, 'init', '-q', '-b', 'main');
  sh(project, 'config', 'user.name', 'T');
  sh(project, 'config', 'user.email', 't@localhost');
  sh(project, 'add', '-A');
  sh(project, 'commit', '-q', '-m', 'start');
  const hub = new AgentHubDB({ dbPath: path.join(home, 'hub.db'), homeDir: home, agentName: 'tester' });
  hub.upsertProject({ slug: 'demo', name: 'Demo', local_path: project });
  if (tests) setJobSettings(hub, { project: 'demo', test_command: `${NODE} test.mjs` });
  for (const [id, a] of Object.entries(agents)) if (trial) hub.setSyncMeta(`agent_trial:${id}`, JSON.stringify({ ok: true, way: a.edits }));
  const t = {
    root, home, project, hub, agents, runner: new JobRunner(hub, { agents }),
    add: (extra = {}) => createJob(hub, { project_slug: 'demo', title: 'Fix add', request: 'add() must add.', files: ['src/add.mjs'], ...extra }, { agents }),
    async run(job) { t.runner.tick(); while (t.runner.running.size) await Promise.all([...t.runner.running.values()].map((r) => r.promise)); return getJob(hub, job.id); },
    async go(extra) { return t.run(await t.add(extra)); },
    code: () => fs.readFileSync(path.join(project, 'src/add.mjs'), 'utf8').replace(/\r\n/g, '\n'),
    copies: () => (fs.existsSync(path.join(home, 'worktrees')) ? fs.readdirSync(path.join(home, 'worktrees')) : []),
  };
  try { return await fn(t); } finally {
    await t.runner.close();
    hub.close();
    await removeFolder(root);
  }
}
