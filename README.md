# Agent Hub

Agent Hub lets the coding agents on your PC (Codex, Claude Code, Antigravity, Grok Build, Gemini CLI and local Ollama models) work together:

- **Jobs:** one agent changes your code, the hub runs your tests, a different agent reviews the change, and you decide whether to keep it. Your project stays as it is until you press **Accept**.
- **Shared tasks and memory:** one agent can continue where another stopped, for example when it runs out of tokens.
- **Discussions:** ask several agents the same question and let them check each other's answers.

Everything runs and is stored on your own PC. There is nothing to install besides Node.js, and no packages are downloaded.

## Read this first
- **Agents write code, and that code is then run on your PC** by your test command, with your rights. The hub does not lock it in. Only use jobs on projects where that is fine for you.
- **Agents you call can change files directly.** Codex, Claude, Antigravity and Grok can edit files in the project folder you call them for, use the web, and call other agents. They are told to change files only when you ask for it, but nothing asks you first. Before each call the hub saves a restore point, and **History** has a button to put the files back. It does not cover everything (see [Waking Other Agents](#waking-other-agents)), so keep the project in Git. If you want to check a change before it reaches your files, use a job.
- **In a discussion agents only read.** They cannot change files, and neither can agents they call.
- **The dashboard has no login.** Only this PC can open it, but any program running under your account could use it.
- **The password filter cannot catch everything.** Known key formats are hidden before anything is saved, but never put passwords or keys in the hub.
- Agents use your own accounts and their limits. The hub does not add any cost of its own.
- This is a hobby project without any guarantee. Keep backups, and look at a change before you accept it.

## What you need
- [Node.js](https://nodejs.org) 22.5 or newer, and [Git](https://git-scm.com).
- At least two of these, installed and signed in: Codex CLI, Claude Code, Antigravity CLI (`agy`), Grok Build, Gemini CLI, [Ollama](https://ollama.com) with a model. Jobs need two, because nobody reviews their own work.

### What was really tested
| Agent | Passed the job trial | System |
|---|---|---|
| Codex CLI 0.179 | Yes, edits files directly | Windows 11 |
| Claude Code 2.1 | Yes, edits files directly | Windows 11 |
| Antigravity CLI 1.6 | Yes, edits files directly. Its start costs far more tokens than the others (about 33,000 for each call). | Windows 11 |
| Ollama | No. A 9B model (qwen3.5) wrote a correct fix, but approved a change with a clear mistake in it. A larger model may pass, so run the trial with yours. | Windows 11 |
| Grok Build 2.0.25 | Yes, edits files directly | Windows 11 |
| Gemini CLI | Not tested | |

macOS and Linux were not tested. On Windows, Codex needs Windows 11 24H2 or newer to edit files safely.

## Install
```
git clone https://github.com/wing9419/agent-hub-local.git
cd agent-hub-local
```

**Start the dashboard.** On Windows, run `start_dashboard.bat`. The hub then runs behind an icon in the system tray, near the clock. On other systems, run `node src/http_server.mjs` and open http://127.0.0.1:8790.

**Connect your agents (optional).** Jobs on the dashboard work without this. To let your agents use the hub's tools themselves, run:
```
node setup_clients.mjs
```
This shows what it would add to the settings of the agent apps it finds, and asks before it changes anything. Restart those apps afterwards. The **Apps** page of the dashboard does the same, and shows which apps are really connected. See [Connecting apps](#connecting-apps).

## Connecting apps
Open **Apps** on the dashboard, or run `node setup_clients.mjs`. Both show the exact change first and keep a copy of the settings file on this PC.

| Command | What it does |
|---|---|
| `node setup_clients.mjs` | Shows the changes, then asks. Without a terminal to ask in, it changes nothing. |
| `--yes` | Makes the changes without asking. |
| `--only codex,grok,cursor` | Only these settings files. For all of Grok, use `grok,cursor`. |
| `--list` | Earlier changes, with their numbers. |
| `--undo ID` or `--undo all` | Puts the settings back. |

- Only the `agent-hub` entry is changed. Running setup again changes nothing. A settings file that is broken, or written in a way setup does not know, is left alone and you are told why.
- **Undo** gives back the exact file if nothing else changed in it. If you changed other settings since then, only the `agent-hub` entry is put back. If that entry itself was changed, undo refuses and shows the difference without its values. It also refuses if the settings folder was moved or replaced since setup. Changes that setup of 2.0.0 or 2.0.1 made cannot be undone by the hub: take the `agent-hub` entry out of the file yourself. On a drive that gives folders no usable number, such as some network drives, setup leaves the file alone.
- Close the app before you set up or undo. If it saves its settings at the very same moment, that one change could be lost.
- **Restart the app yourself after setup.** The hub never closes or restarts an app.
- **Connected** means that the app itself started the hub and loaded its tools. An installed program, correct settings or a passed **Test settings** do not count. A closed app is shown as closed, not as failed.
- If the hub cannot tell which app is connected, it says so and counts neither.
- Whether an app is signed in is only known from the last time the hub called it. The hub does not test this, because that would use tokens.
- **Grok has two settings files.** The command line uses `~/.grok/config.toml`. Grok Build desktop uses `~/.cursor/mcp.json`, which Cursor reads too, so both use the same agent name in the hub. Grok chats that run in the cloud cannot reach this PC.
- Windows that still run Agent Hub 1.9 or older cannot report themselves. The hub looks for them in the list of running programs and asks you to restart them.

## Your first job
1. **Register your project.** It has to be a Git repository with at least one commit. From the hub's folder:
   ```
   node setup_clients.mjs --add-project "C:\path\to\your\project"
   ```
   Or ask a connected agent to register it with `upsert_project`.
2. On the dashboard, open **Job agents and tests** and press **Run trial** for at least two agents. The trial takes a few minutes and uses some tokens. It checks that the agent can fix a small bug, cannot change files outside its folder, and notices a mistake in a review.
3. In the same place, choose your project and enter its test command, for example `npm test`.
4. Open **New job**, say what should be changed, and press **Start job**.
5. When the job is waiting for you, press **See changes**, then **Accept** or **Reject**. **Undo** takes an accepted change back out.

## How jobs work
A job changes code from start to finish: one agent builds, the hub runs your tests, a different agent reviews, and you decide. Everything happens in a temporary copy (`~/.agent-hub/worktrees`), so your project stays as it is until you press **Accept**.

1. Under **Job agents and tests**, run the trial for at least two agents, and set the project's test command (for example `npm test`).
2. Start a job on the dashboard, or ask any agent to use `create_job`. The project has to be a Git repository.
3. If a test fails or the reviewer asks for changes, the builder gets only that part back. After 3 tries, or the same failure twice, the job stops and says why.
4. **Accept** adds the work to your project as one commit. **Undo** adds a commit that reverses it. Jobs never upload anything.

- **Every agent has the same rights.** Whoever did a role least recently is next, and nobody reviews their own work. You can also choose for each job. A new agent joins with one entry in `src/agents.mjs` and the same trial. Agents that cannot edit files themselves answer with exact edits, and the hub makes them.
- Accept is refused if your project has changes that are not saved in Git. If the project moved on in the meantime, the work is tested and reviewed again first.
- **Accept without asking** can be switched on for each project. It still waits for you if there is no test command, if the job changed tests, dependencies, build scripts or instructions for agents, if it deleted files, or if it changed more than 400 lines or 15 files.
- **Tests run code that an agent wrote, on this PC, with your rights.** The hub gives them no hub or login variables, but it does not lock them in. Only use jobs on projects where that is fine for you.
- The temporary copy has only the files that are in Git. If your tests need installed packages, let the test command install them (for example `npm ci && npm test`).
- Agent tools cannot accept a job or change these settings. The dashboard has no login, though, so another program on your PC could still press its buttons.

### Several jobs, or a whole night
- Ask the agent you are talking to for a plan (`plan_jobs`). The jobs appear as one card, and nothing starts until you press **Start**.
- A job can start after a set time, or build on another job. If a job is rejected or undone, the jobs that build on it are stopped. If it gets stuck, they wait.
- 1 to 3 jobs run at the same time (1 at first), with different builders where possible. Jobs in one project take turns, unless you allow otherwise for that project.
- If an agent runs out of tokens, the job tries again every 30 minutes. If you allowed it for that job, another agent takes over.
- No new job starts after 2 stuck jobs in a row (press **Go on**), at the token limit for 12 hours, at the daily call limit, or with less than 3 GB of free disk space. Jobs already under way are finished.
- **The last 16 hours** shows what is waiting for you, what got stuck and why.
- The PC has to stay awake. The hub does not change your power settings.

| Setting in `settings.json` | Default | Meaning |
|---|---|---|
| `max_build_rounds` | 3 | Tries to build one job. |
| `max_calls_per_job` | 8 | Calls to agents for one job. |
| `max_tokens_per_job` | 300000 | New and written tokens for one job. Reused text is shown but not counted. Checked between calls. |
| `agent_models` | none | For example `{"claude": "model-name"}`. Without it, each app uses the model you set there. |

## Tasks and Handoffs
- Only one agent can claim a task. While its lease is active, changes by others are refused (`lease_conflict`) unless they pass `force: true`. The change is then written to the task's log with their `force_reason`.
- The lease ends when a task is set to anything other than `in_progress`, so blocked and waiting tasks are free to take. The dashboard can also release a task.
- A takeover says how sure the claim is. `claim.state` is `confirmed` when the other devices will see it, and `provisional` when sync did not finish and another device may have claimed the same task. If two devices claim one task, the claim that reached GitHub first wins, and the other device gets `claim_lost` or, if it was offline, a `lease_conflict` on its next change.
- An unknown `project_slug` is refused when claiming or moving a task, instead of picking another project's task.
- Pass `expected_version` to have an update refused if the task changed since you read it (`version_conflict`).
- `user_instruction` keeps the user's exact words. They appear in every handoff and takeover, and are replaced only with `replace_user_instruction: true`.
- If two devices edit the same thing at once, the edit with the higher version wins, or the later one if they are equal. The other edit is kept under "Needs attention", even if it was made offline while the other device saved many times. Each synced row lists the last edit it includes from every device.

Two conversations that use the same agent name on the same PC look identical to the hub. A takeover then succeeds with a warning.

## Several devices (optional)
Sync is off at first. To share tasks and memory between your devices, make a **private** GitHub repository of your own, and run this on each device:
```
node setup_clients.mjs --sync-repo https://github.com/YOUR-NAME/YOUR-PRIVATE-REPO.git
```
**Sync copies the hub's own notes, not your projects.** Tasks, messages, memories, and the names and locations of your devices and project folders are stored there. The files in your projects never are: move those between devices with each project's own Git repository. Jobs, call history and restore points stay on the PC they were made on.

## Waking Other Agents
`summon_agent` and `run_discussion` start the other agent's command-line app. Every call is recorded, so failures (out of tokens, not signed in, timed out) appear on the board in plain words, and answers already received are kept. Replies include `calls_left_today`.

- In a blind discussion, the first answers are collected at the same time, without anyone seeing the others. They never count as agreement. Agreement needs a later round in which everyone has read the other answers.
- Pass `files` (such as `src/app.js` or `src/app.js:10-80`) to send project files with the question. A woken Codex often cannot open files itself. Files that usually hold secrets, such as `.env`, are refused.
- `consensus_reached` is true only if every agent that was asked agreed. If one dropped out, `agreed_by` lists those who agreed.
- `timeout_sec` can be up to 900. Allow 600 or more when an agent has to read code.
- Called agents have equal rights. When you call one of them, Codex, Claude, Grok and Antigravity can read files, change files in the project folder they are called for, use the web, and call other agents through the hub. Gemini CLI and Ollama only answer with text.
- In a discussion nobody changes files, because several agents work at the same time. This also counts for agents that a participant calls.
- **Restore points:** before each call that may change files, the hub remembers the project's files, also those you have not saved in Git. The answer lists what changed, and **History** has a button to put those files back, or to bring the changes back again. A file that was changed again later is left alone. The last 20 calls with changes are kept for each project.
  - In a Git project this is stored in its own Git data under `refs/agent-hub`. Your branch, index and commits stay as they are, and a normal `git push` does not send it (`git push --mirror` does).
  - For a folder without Git the hub keeps the copy itself, without `.env` files and generated folders such as `node_modules` and Unity's `Library`. The first call for such a folder can take longer to start.
  - Files that Git ignores are not remembered, and there is no restore point if more than 300 MB of files are not saved in Git. The answer says so.
- After an update, agent apps that were already open keep using the old hub code until you restart them. They appear under **Needs attention** and on the **Apps** page, and their agent is told too.
- Commands are the exception: each app decides that itself. Codex runs them in its sandbox (on Windows this needs Windows 11 24H2). Grok gets no command tool, because its sandbox does not work on Windows. Antigravity's commands are refused too.
- With a `task_id`, the woken agent also gets the user's exact words.

Limits are read from `settings.json` in the hub's data folder (`~/.agent-hub`). They cannot be changed through the API or MCP tools.

| Setting | Default | Meaning |
|---|---|---|
| `daily_call_cap` | 60 | Calls per day to Codex, Claude, Antigravity, Grok and Gemini. Local Ollama is not counted. |
| `max_concurrent_calls` | 3 | Calls running at the same time. |
| `max_call_depth` | 2 | 2 means a called agent can call others, and those cannot call any further. 1 turns that off. |
| `discussion_time_limit_sec` | 900 | Total time for one discussion. |

The hub counts calls, not money or tokens. The depth is also worked out from the calls under way, because not every app passes its environment on. The daily cap applies either way.

## Security and Privacy
- The dashboard listens only on this PC and refuses requests from other websites or with a forged host name. It has no login, so any program running under your account can use it.
- Woken agents start only inside registered project folders. Text from the board is marked as untrusted data in their prompts. This lowers the risk of an agent following instructions hidden in a message, but does not remove it.
- Well-known key formats, fields named like a secret, and a label with its value on one line (`password: …`) are replaced with `[REDACTED_SECRET]` when saved and again before syncing. Hidden text cannot be recovered, so ordinary words after a label like `token:` are left alone. This is a safety net and cannot catch everything, so never put secrets in the hub. Data synced earlier stays in the Git history.

## Backups
A checked copy of the database is saved every day in `~/.agent-hub/backups` (the last 7 are kept). To restore one: close the dashboard and all agent apps, then replace `~/.agent-hub/hub.db` with it and delete `hub.db-wal` and `hub.db-shm` if they are there.

## Remove it
1. Quit it from the tray icon, and close your agent apps.
2. Run `node setup_clients.mjs --undo all`, or remove the `agent-hub` entry from the settings of each agent app. Setup from 1.9 or older kept copies ending in `.before-agent-hub` next to the settings files.
3. Delete this folder, and `.agent-hub` in your user folder. That second one holds all tasks, memories and backups.

## Development
`npm test` runs all tests in temporary folders with stand-in agents. It never calls a real agent and never touches your data. A new agent joins with one entry in `src/agents.mjs` and the same trial as all others.

## Licence
MIT, see [LICENSE](LICENSE).
