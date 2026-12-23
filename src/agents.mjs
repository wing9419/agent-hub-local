import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runOllamaAgent } from './ollama.mjs';

// The one list of agents that can plan, build and review jobs. A new agent joins with one entry here plus the trial (trial.mjs).
// Job code never names an agent. An entry has:
//   name     what the user sees
//   bin      the program to start
//   edits    'direct' (it edits files in the job folder itself) or 'text' (it answers with edits and the hub makes them)
//   call     ({ role: 'build' | 'review', session, model }) => program arguments. The prompt always goes in on stdin.
//   prompt   optional: turns the prompt into what the program reads on stdin
//   ask      instead of bin: async ({ prompt, model, timeoutMs, signal, role, cwd, session }) => { text, session, tokens }
//   read     (event, out) => fills in out.text, out.session, out.tokens, out.error and out.activity from one line of its output
// Building may only change the job folder and reviewing may change nothing. "Approve everything" options are never used.
const usage = (fresh, cached, out) => ({ fresh: Math.max(0, fresh || 0), cached: cached || 0, out: out || 0 });
const fileName = (p) => String(p || '').split(/[\\/]/).at(-1);
const did = (tool, file) => (/write|edit|replace|patch|create/i.test(tool) ? `Editing ${fileName(file)}` : `Reading ${fileName(file)}`);

// Codex is started without the user's extra servers and plugins, but keeps the model the user chose.
function codexModel(home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  let text = '';
  try { text = fs.readFileSync(path.join(home, 'config.toml'), 'utf8').split(/^\s*\[/m)[0]; } catch {}
  const pick = (key) => text.match(new RegExp(`^${key}\\s*=\\s*"([\\w.:/-]+)"`, 'm'))?.[1];
  return ['model', 'model_reasoning_effort'].flatMap((k) => (pick(k) ? ['-c', `${k}=${pick(k)}`] : []));
}

// Windows needs its sandbox named, or Codex can only read. "mxc" needs no administrator setup, but it needs Windows 11 24H2 or later.
// The temp folder is writable by default, so it is taken out. Connectors, plugins and image tools only cost tokens here.
const CODEX_SAFE = ['-c', 'approval_policy=never', '-c', 'windows.sandbox=mxc', '-c', 'sandbox_workspace_write.exclude_tmpdir_env_var=true', '-c', 'sandbox_workspace_write.exclude_slash_tmp=true',
  ...['apps', 'plugins', 'image_generation', 'computer_use'].flatMap((f) => ['--disable', f])];

export const AGENTS = {
  codex: {
    name: 'Codex', bin: 'codex', edits: 'direct',
    call: ({ role, session, model }) => ['exec', ...(session ? ['resume'] : []), '--json', '--skip-git-repo-check', '--ignore-user-config', ...CODEX_SAFE, ...codexModel(),
      ...(model ? ['-m', model] : []), '-c', `sandbox_mode=${role === 'build' ? 'workspace-write' : 'read-only'}`, ...(session ? [session] : []), '-'],
    read(e, out) {
      if (e.type === 'thread.started') out.session = e.thread_id;
      const item = e.item || {};
      if (item.type === 'agent_message' && item.text) out.text = item.text;
      if (item.type === 'file_change') out.activity = did('edit', item.changes?.[0]?.path);
      if (item.type === 'command_execution') out.activity = 'Looking through the files';
      if (e.type === 'turn.completed') out.tokens = usage((e.usage?.input_tokens || 0) - (e.usage?.cached_input_tokens || 0), e.usage?.cached_input_tokens, e.usage?.output_tokens);
      if (e.type === 'turn.failed' || e.type === 'error') out.error = e.error?.message || e.message || 'Codex reported an error.';
    },
  },
  claude: {
    name: 'Claude', bin: 'claude', edits: 'direct',
    call: ({ role, session, model }) => ['-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands',
      '--permission-prompts', 'none', '--permission-mode', role === 'build' ? 'acceptEdits' : 'default', '--tools', role === 'build' ? 'Read,Edit,Write,Glob,Grep' : 'Read,Glob,Grep',
      ...(session ? ['--resume', session] : []), ...(model ? ['--model', model] : [])],
    read(e, out) {
      if (e.session_id) out.session = e.session_id;
      for (const c of (e.type === 'assistant' && e.message?.content) || []) if (c.type === 'tool_use') out.activity = c.input?.file_path ? did(c.name, c.input.file_path) : 'Looking through the files';
      if (e.type !== 'result') return;
      out.text = String(e.result || '');
      out.tokens = usage((e.usage?.input_tokens || 0) + (e.usage?.cache_creation_input_tokens || 0), e.usage?.cache_read_input_tokens, e.usage?.output_tokens);
      if (e.is_error) out.error = out.text || e.subtype || 'Claude reported an error.';
    },
  },
  antigravity: {
    name: 'Antigravity', bin: 'agy', edits: 'direct',
    call: ({ role, session, model }) => ['--mode', role === 'build' ? 'accept-edits' : 'plan', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands',
      ...(session ? ['--conversation', session] : []), ...(model ? ['--model', model] : []), '-p', ''],
    prompt: (text) => `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`,
    read(event, out) {
      const e = event.result || event;
      if (e.conversation_id) out.session = e.conversation_id;
      const tool = e.step_update?.tool_info;
      if (tool) out.activity = tool.parameters?.Path ? did(tool.name, tool.parameters.Path) : 'Looking through the files';
      if (e.response) out.text = e.response;
      if (e.usage) out.tokens = usage(e.usage.input_tokens, e.usage.cache_read_tokens, (e.usage.output_tokens || 0) + (e.usage.thinking_tokens || 0));
      if (e.denied_actions?.length) out.denied = true; // It stops at the first thing it is not allowed to do.
      if (e.error) out.error = String(e.error?.message || e.error);
    },
  },
  grok: {
    name: 'Grok', bin: 'grok', edits: 'direct',
    // Its sandbox does not work on Windows, so it gets no command tool, and only edits below the job folder are approved.
    call: ({ role, session, model }) => ['--output-format', 'streaming-json', '--no-auto-update', '--no-memory', '--no-subagents', '--disable-web-search', '--deny', 'MCPTool', '--permission-mode', 'dontAsk',
      '--tools', role === 'build' ? 'read_file,grep,list_dir,search_replace,write' : 'read_file,grep,list_dir', ...(role === 'build' ? ['--allow', 'Edit(./**)'] : []),
      ...(session ? ['--resume', session] : []), ...(model ? ['--model', model] : []), '-p'],
    read(e, out) {
      if (e.type === 'text') out.text += e.data || '';
      if (e.type === 'tool_call') {
        out.text = ''; // What it says between steps is not the answer.
        const file = e.rawInput?.path || e.rawInput?.file_path || e.rawInput?.target_file;
        out.activity = file ? did(e.toolName, file) : 'Looking through the files';
      }
      if (e.sessionId) out.session = e.sessionId;
      if (e.type === 'end' && e.usage) out.tokens = usage(e.usage.input_tokens, e.usage.cache_read_input_tokens, e.usage.output_tokens);
      if (e.type === 'end' && e.stopReason === 'cancelled') out.denied = true; // It stops at the first thing it is not allowed to do.
      if (e.type === 'error' || (e.type === 'end' && e.error)) out.error = String(e.message || e.error?.message || e.error || 'Grok reported an error.');
    },
  },
  gemini: { name: 'Gemini CLI', bin: 'gemini', edits: 'text', call: ({ model }) => (model ? ['-m', model] : []) },
  ollama: {
    name: 'Local Ollama', edits: 'text',
    ask: async ({ prompt, model, timeoutMs, signal }) => ({ text: (await runOllamaAgent(prompt, { model, timeoutMs, signal })).reply, tokens: null }),
  },
};
