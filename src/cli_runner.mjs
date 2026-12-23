import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const MAX_ARG_PROMPT_CHARS = 28000; // Windows allows about 32,767 characters for a whole command line.

// For this call only. agy does not save it. Without the deny rule, trying one terminal command ends its whole answer. With it, agy gets a refusal and goes on.
const AGY_RIGHTS = JSON.stringify({ permissions: { allow: ['mcp(agent-hub/*)'], deny: ['command(*)'] } });

export function isWindowsScript(binary) {
  return process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(binary || ''));
}

// Model names are the only caller-supplied text that becomes a command argument, so keep them to a strict shape.
export function safeModelName(raw) {
  const model = String(raw || '').trim();
  if (!model) return '';
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,119}$/.test(model)) {
    throw new Error('Invalid model name. Use letters, numbers and . _ : / @ - only.');
  }
  return model;
}

// Every called agent has the same rights: read files, change files in the folder it is started in, use the web, and use Agent Hub (also to call others).
// In a discussion everyone only reads, because several agents work at the same time.
// Anything else follows the rules the user set in that app. "Approve everything" options are never used.
function codexRights(readOnly, home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  let config = '';
  try { config = fs.readFileSync(path.join(home, 'config.toml'), 'utf8'); } catch {}
  const set = ['approval_policy=never', `sandbox_mode=${readOnly ? 'read-only' : 'workspace-write'}`];
  if (process.platform === 'win32' && Number(os.release().split('.')[2]) >= 26100) set.push('windows.sandbox=mxc'); // Without it Codex can only read. Needs Windows 11 24H2.
  if (/^\s*\[mcp_servers\.agent-hub\]/m.test(config)) set.push('mcp_servers.agent-hub.default_tools_approval_mode=approve');
  return set.flatMap((s) => ['-c', s]);
}

// Decides how each CLI receives its prompt. Everything that can read stdin does.
export function buildCliCall(target, binary, prompt, modelOverride = '', { readOnly = false } = {}) {
  const model = safeModelName(modelOverride);
  if (target === 'codex') {
    return { args: ['exec', '--skip-git-repo-check', ...codexRights(readOnly), ...(model ? ['-m', model] : []), '-'], stdinText: prompt };
  }
  if (target === 'claude') {
    return { args: ['-p', '--permission-mode', readOnly ? 'default' : 'acceptEdits', '--allowedTools', 'mcp__agent-hub,WebSearch,WebFetch', ...(readOnly ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : []), ...(model ? ['--model', model] : [])], stdinText: prompt };
  }
  if (target === 'gemini') {
    return { args: model ? ['-m', model] : [], stdinText: prompt };
  }
  if (target === 'grok') {
    // Its sandbox does not work on Windows, so it gets no command tool. Tools it may not use are left out, because it ends its whole answer at the first refusal.
    return { args: ['--output-format', 'streaming-json', '--no-auto-update', '--tools', `read_file,grep,list_dir,${readOnly ? '' : 'search_replace,write,'}web_search,web_fetch`,
      ...(readOnly ? [] : ['--allow', 'Edit(./**)']), '--allow', 'MCPTool(agent-hub__*)', '--allow', 'WebSearch', '--allow', 'WebFetch', ...(model ? ['--model', model] : []), '-p'], stdinText: prompt };
  }
  if (target === 'antigravity') {
    // agy has no documented way to read a plain-text prompt from stdin, so it goes in as one direct argument.
    if (isWindowsScript(binary)) {
      throw new Error('Antigravity must be started from agy.exe. A .cmd or .bat wrapper is refused because the prompt would pass through cmd.exe.');
    }
    if (prompt.length > MAX_ARG_PROMPT_CHARS) {
      throw new Error(`This prompt is too long for Antigravity (${prompt.length} characters, limit ${MAX_ARG_PROMPT_CHARS}). Shorten it or use a new topic.`);
    }
    // Without a mode agy uses "auto", which may change files in other Git projects without asking (seen with 1.6.2).
    return { args: ['--mode', readOnly ? 'plan' : 'accept-edits', '--settings', AGY_RIGHTS, '-p', prompt, ...(model ? ['--model', model] : [])], stdinText: '' };
  }
  throw new Error(`Unsupported target "${target}". Use one of: codex, claude, grok, gemini, antigravity, ollama.`);
}

export function killProcessTree(child) {
  if (!child?.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 }, () => {
        try { child.kill(); } catch {}
        resolve();
      });
    });
  }
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  return Promise.resolve();
}

export class CliError extends Error {
  constructor(message, { kind = 'crashed', stdout = '', stderr = '', exitCode = null } = {}) {
    super(message);
    this.kind = kind; // timed_out | cancelled | crashed | not_started
    this.stdout = stdout;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export function runCliAgent(binary, args, { cwd, timeoutMs, stdinText = '', env = {}, signal = null, onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const viaCmd = isWindowsScript(binary);
    if (viaCmd && (/["%\r\n]/.test(binary) || args.some((a) => !/^[A-Za-z0-9._:/@,=()*-]*$/.test(a)))) {
      return reject(new CliError(`Refusing to run an unusual program path or argument: ${binary}`, { kind: 'not_started' }));
    }
    if (signal?.aborted) return reject(new CliError('Cancelled before it started.', { kind: 'cancelled' }));

    let child;
    try {
      // For .cmd shims, args hold only fixed flags and a checked model name (see buildCliCall).
      child = spawn(viaCmd ? [`"${binary}"`, ...args.map((a) => (/^[^()*]+$/.test(a) ? a : `"${a}"`))].join(' ') : binary, viaCmd ? [] : args, {
        cwd: cwd && fs.existsSync(cwd) ? cwd : process.cwd(),
        windowsHide: true,
        shell: viaCmd,
        detached: process.platform !== 'win32', // Own process group, so the whole tree can be stopped.
        env: { ...process.env, ...env }, // A value of undefined removes that variable.
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return reject(new CliError(err.message, { kind: 'not_started' }));
    }

    const out = { stdout: [], stderr: [], bytes: 0, truncated: false };
    let rest = '';
    const decoder = new TextDecoder();
    const collect = (key) => (chunk) => {
      if (onLine && key === 'stdout') { // Progress is read line by line and only the last part is kept.
        const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
        rest = lines.pop();
        for (const line of lines) if (line.trim()) onLine(line);
        out.stdout = [Buffer.from(lines.join('\n').slice(-4000))];
        return;
      }
      if (out.bytes >= MAX_OUTPUT_BYTES) { out.truncated = true; return; }
      out[key].push(chunk);
      out.bytes += chunk.length;
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));

    let stopKind = '';
    let settled = false;
    let graceTimer = null;
    const text = (key) => Buffer.concat(out[key]).toString('utf8').trim();

    const finish = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (onLine && rest.trim()) onLine(rest);
      clearTimeout(graceTimer);
      signal?.removeEventListener('abort', onAbort);
      const detail = { stdout: text('stdout'), stderr: text('stderr'), exitCode };
      if (stopKind === 'timed_out') {
        return reject(new CliError(`No finished answer within ${Math.round(timeoutMs / 1000)} seconds, so it was stopped.`, { kind: 'timed_out', ...detail }));
      }
      if (stopKind === 'cancelled') return reject(new CliError('Cancelled.', { kind: 'cancelled', ...detail }));
      if (spawnErr) return reject(new CliError(spawnErr.message, { kind: 'not_started', ...detail }));
      if (exitCode !== 0) return reject(new CliError(`${path.basename(binary)} stopped with exit code ${exitCode}.`, { kind: 'crashed', ...detail }));
      if (!detail.stdout.trim() && /no output produced/i.test(detail.stderr)) return reject(new CliError('It stopped because it tried something a called agent may not do.', { kind: 'crashed', ...detail }));
      resolve({ text: detail.stdout || detail.stderr, truncated: out.truncated });
    };

    const stop = async (kind) => {
      if (settled || stopKind) return;
      stopKind = kind;
      await killProcessTree(child);
      graceTimer = setTimeout(() => finish(null), 3000);
    };
    const onAbort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timed_out'), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
    // A grandchild can keep the pipes open after the CLI itself has ended. Do not wait for it forever.
    child.on('exit', (code) => { if (!settled && !graceTimer) graceTimer = setTimeout(() => finish(code), 2000); });

    child.stdin.on('error', () => {}); // The CLI may exit without reading its input.
    child.stdin.end(stdinText || '');
  });
}
