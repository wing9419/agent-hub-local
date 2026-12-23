import { AGENTS } from './agents.mjs';

// The tools other agents see. Every agent loads this text in every session, so it is kept short.
const S = { type: 'string' };
const N = { type: 'number' };
const B = { type: 'boolean' };
const LIST = { type: 'array', items: S };
const say = (type, description) => ({ ...type, description });
const oneOf = (...values) => ({ ...S, enum: values });
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const tool = (name, description, properties = {}, required = [], annotations = undefined) => ({
  name, description, ...(annotations ? { annotations } : {}), inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
});

const AGENT = oneOf(...Object.keys(AGENTS));
const TASK_STATUS = oneOf('todo', 'in_progress', 'blocked', 'handed_off', 'done');
const PRIORITY = oneOf('low', 'normal', 'high', 'urgent');
const PROJECT_STATUS = oneOf('active', 'paused', 'archived');
const CHECKED = oneOf('untested', 'passing', 'failing');
const MEMORY_KIND = oneOf('preference', 'architecture', 'decision', 'fact', 'pitfall', 'rule');
const WORDS = say(S, "The user's exact words, unedited.");
const VERSION = say(N, 'Version you last read. Refused if it changed since.');
const WHY = say(S, 'Why force is needed, logged for the other agent.');
const STEPS = { type: 'array', items: { type: 'object', properties: { title: S, status: oneOf('pending', 'in_progress', 'done', 'blocked', 'skipped'), notes: S } } };
const FILES = { ...LIST, maxItems: 20, description: 'Project files to send, e.g. "src/app.js:10-80". Needs project_slug or cwd. Use for reviews.' };
const TIMEOUT = say(N, 'Seconds per answer, 10-900 (default 300). Use 600+ if code must be read. Late answers are still saved on the board.');

export const TOOLS = [
  tool('hub_status', 'Device, sync state, projects, open tasks and recent handoffs.', { sync: say(B, 'Pull first (default true).') }, [], READ),
  tool('upsert_project', 'Register or update a shared project and its folder on this device.', {
    slug: S, name: S, local_path: say(S, 'Absolute path on this device.'), repo_url: S, default_branch: S, summary: S, tech_stack: LIST,
    conventions_md: say(S, 'Rules, build commands and pitfalls.'), status: PROJECT_STATUS,
  }, ['slug']),
  tool('list_projects', 'Shared projects with their folder on each device.', { status: PROJECT_STATUS }, [], READ),
  tool('create_task', 'Create a shared task that another agent can take over.', {
    project_slug: S, title: S, goal: say(S, 'What done looks like.'), user_instruction: WORDS, status: TASK_STATUS, priority: PRIORITY, plan_md: S, steps: STEPS, current_step: S, blockers: LIST,
    next_action: say(S, 'Exact next step.'), git_branch: S, git_commit: S, touched_files: LIST, verification_status: CHECKED, agent: say(S, 'Your agent name, if not the default.'),
  }, ['title']),
  tool('update_task', 'Update a task and renew your lease. Any status except in_progress releases the lease.', {
    task_id: S, project_slug: S, title: S, goal: S, status: TASK_STATUS, priority: PRIORITY, plan_md: S, steps: { type: 'array', items: { type: 'object' } }, current_step: S, blockers: LIST, next_action: S,
    git_branch: S, git_commit: S, touched_files: LIST, verification_status: CHECKED, agent: S, user_instruction: WORDS, replace_user_instruction: B, expected_version: VERSION,
    force: say(B, "Override another agent's lease."), force_reason: WHY, sync: say(B, 'Push after (default false).'),
  }, ['task_id']),
  tool('handoff_task', 'Hand a task to another agent or device: saves a snapshot, releases the lease and pushes.', {
    task_id: S, summary: say(S, 'Current state and what is done.'), what_changed: S, exact_next_steps: say(S, 'What the next agent does first.'), open_questions: S, key_files: LIST, git_branch: S, git_commit: S,
    git_diff_stat: S, steps: { type: 'array', items: { type: 'object' } }, blockers: LIST, verification_status: CHECKED, to_agent: say(S, 'Agent name or "any".'),
    reason: oneOf('quota_limit', 'switch_model', 'switch_device', 'user_request', 'blocked', 'checkpoint'), user_instruction: WORDS, expected_version: VERSION, force: B, force_reason: WHY, agent: S,
  }, ['task_id', 'summary', 'exact_next_steps']),
  tool('takeover_task', 'Claim a task and get everything needed to continue it. claim.state is "provisional" when other devices could not be checked.', {
    task_id: say(S, 'Omit for the latest handed-off task.'), project_slug: S, force: say(B, "Override another agent's lease."), force_reason: WHY, lease_minutes: say(N, 'Default 30.'), agent: S, sync: say(B, 'Default true.'),
  }),
  tool('list_tasks', 'List shared tasks.', { project_slug: S, status: TASK_STATUS, owner_agent: S, limit: N }, [], READ),
  tool('save_memory', 'Save a lasting fact, decision, pitfall or rule for all agents. Never include secrets.', {
    title: S, content: S, category: MEMORY_KIND, project_slug: say(S, 'Omit for all projects.'), tags: LIST, agent: S, sync: say(B, 'Default true.'),
  }, ['title', 'content']),
  tool('search_memory', 'Search shared memory.', { query: say(S, 'Empty lists the latest.'), project_slug: S, category: MEMORY_KIND, limit: N }, [], READ),
  tool('log_run', 'Log a result, such as a test run or build.', {
    task_id: S, project_slug: S, kind: oneOf('command', 'test', 'build', 'deploy', 'artifact', 'note', 'error'), summary: S, exit_code: N, output_snippet: S, artifact_ref: S, agent: S,
  }, ['summary']),
  tool('sync_now', 'Pull and push with the private sync repository now.'),
  tool('post_message', 'Post to the shared Discussion Board.', {
    topic: say(S, 'Default "general".'), body: S, to_agent: say(S, 'Agent name or "all".'), kind: oneOf('chat', 'proposal', 'review', 'decision', 'question', 'reply'), task_id: S, project_slug: S, reply_to_id: S, agent: S, sync: say(B, 'Default true.'),
  }, ['body']),
  tool('read_messages', 'Read the Discussion Board.', { topic: S, task_id: S, project_slug: S, to_agent: S, limit: N, sync: say(B, 'Pull first (default true).') }, [], READ),
  tool('list_available_agents', 'Which agents can be woken on this PC.', {}, [], READ),
  tool('summon_agent', 'Call another agent, get its answer and post it on the board. It can also change files in the project when asked, and the reply lists them.', {
    target: AGENT, prompt: S, topic: S, task_id: say(S, 'Task to share with it.'), project_slug: S, model: S, max_words: say(N, 'Rough answer length.'), files: FILES, cwd: S, timeout_sec: TIMEOUT, agent: S, sync: say(B, 'Default true.'),
  }, ['target', 'prompt']),
  tool('run_discussion', 'Let 2 or more agents discuss until they agree or the rounds end. They can read files but not change them.', {
    agents: { type: 'array', items: AGENT, minItems: 2 }, prompt: S, topic: S, max_rounds: say(N, '1-6 (default 3).'), mode: oneOf('freeform', 'code-review', 'senate'),
    blind: say(B, 'First answers are independent and names are hidden (default true).'), max_words: say(N, 'Per answer (default 180, 0 = no limit).'), chairman: say(AGENT, 'Writes a summary at the end.'), task_id: S, project_slug: S, files: FILES, cwd: S,
    models: say({ type: 'object' }, 'Agent name to model.'), timeout_sec: TIMEOUT, time_limit_sec: say(N, 'Whole discussion, 30-3600 (default 900).'), agent: S, sync: say(B, 'Default true.'),
  }, ['agents', 'prompt']),
  tool('create_job', 'Queue a code change: one agent builds it in a separate copy, the hub runs the tests, another agent reviews. The user accepts it on the dashboard.', {
    project_slug: S, title: S, request: say(S, 'What to change and how to tell it is right.'), files: say(LIST, 'Project files that matter.'), builder: say(AGENT, 'Only if the user chose one.'), reviewer: say(AGENT, 'Only if the user chose one.'),
    after_job: say(S, 'Job id to build on.'), start_at: say(S, 'Not before this date and time.'), pass_on: say(B, 'Another agent may take over if one runs out of tokens. Only if the user said so.'),
    suggest_test_command: say(S, 'A suggestion. Only the user can set it.'), agent: S,
  }, ['project_slug', 'request']),
  tool('plan_jobs', 'Split a larger request into jobs that the user starts with one press, for example to run overnight.', {
    project_slug: S, agent: S,
    jobs: { type: 'array', items: { type: 'object', properties: { title: S, request: S, files: LIST, after: say(N, 'Number (from 1) of the earlier job in this list to build on.'), start_at: S, builder: AGENT, reviewer: AGENT, pass_on: B }, required: ['title', 'request'] } },
  }, ['project_slug', 'jobs']),
  tool('list_jobs', 'List jobs.', { limit: N }, [], READ),
  tool('get_job', 'One job with its steps and reviews.', { job_id: S }, ['job_id'], READ),
];
