import { CliError, safeModelName } from './cli_runner.mjs';

export const OLLAMA_URL = (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
export const DEFAULT_OLLAMA_MODEL = process.env.AGENT_HUB_OLLAMA_MODEL || ''; // Without it, the first installed model is used.

export async function checkOllamaOnline() {
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { available: false, models: [] };
    const data = await res.json();
    const models = Array.isArray(data?.models) ? data.models.map((m) => m.name).filter(Boolean) : [];
    return { available: true, models };
  } catch {
    return { available: false, models: [] };
  }
}

export async function runOllamaAgent(fullPrompt, { model = '', timeoutMs = 120000, signal = null }) {
  const st = await checkOllamaOnline();
  if (!st.available) {
    throw new CliError(`Ollama is offline at ${OLLAMA_URL}. Start Ollama first.`, { kind: 'not_installed' });
  }
  if (!st.models.length) throw new CliError('Ollama has no model yet. Get one first, for example with: ollama pull qwen3', { kind: 'not_installed' });
  let chosen = safeModelName(model) || DEFAULT_OLLAMA_MODEL || st.models[0];
  if (st.models.length > 0 && !st.models.includes(chosen)) {
    const match = st.models.find((m) => m.startsWith(chosen) || m.includes(chosen));
    chosen = match || (st.models.includes(DEFAULT_OLLAMA_MODEL) ? DEFAULT_OLLAMA_MODEL : st.models[0]);
  }
  const limits = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  const ask = async (extra) => {
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: chosen,
        stream: false,
        keep_alive: '5m',
        ...extra,
        messages: [{ role: 'user', content: fullPrompt }],
      }),
      signal: AbortSignal.any(limits),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}: ${text.slice(0, 300)}`);
    const parsed = JSON.parse(text);
    return String(parsed?.message?.content || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  };
  // A thinking model can use up its room before it answers. Then it is asked once more without thinking.
  const reply = (await ask({})) || (await ask({ think: false }).catch((err) => { if (/^Ollama HTTP/.test(err.message)) return ''; throw err; })); // Some models cannot switch it off.
  return { reply: reply || '(empty response)', model: chosen };
}
