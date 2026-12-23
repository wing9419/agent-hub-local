'use strict';
// Everything shown here can come from another agent or device, so it is only ever added as text, never as HTML.

const $ = (id) => document.getElementById(id);
const NAMES = {
  codex: 'Codex', claude: 'Claude', 'claude-code': 'Claude', 'claude-desktop': 'Claude Desktop', cursor: 'Cursor', antigravity: 'Antigravity', grok: 'Grok', gemini: 'Gemini CLI', 'gemini-cli': 'Gemini CLI',
  ollama: 'Local Ollama', user: 'You', 'web-dashboard': 'You (dashboard)', 'agent-hub': 'Agent Hub', all: 'everyone',
};
const APP_NAMES = { 'codex-cli': 'Codex CLI', 'codex-app': 'Codex app', 'claude-code': 'Claude Code', 'claude-desktop': 'Claude Desktop', antigravity: 'Antigravity', agy: 'Antigravity CLI', 'grok-cli': 'Grok CLI', 'grok-app': 'Grok Build desktop', cursor: 'Cursor', 'gemini-cli': 'Gemini CLI' };
const nameOf = (a) => String(a || '').split(',').map((x) => NAMES[x.trim()] || x.trim()).join(', ');
const STATUS = {
  handed_off: ['Waiting to be taken over', 'warn'], in_progress: ['In progress', 'info'], blocked: ['Blocked', 'bad'], todo: ['To do', ''], done: ['Done', 'good'],
  pending: ['Running', 'info'], failed: ['Failed', 'bad'], timed_out: ['Timed out', 'bad'], interrupted: ['Interrupted', 'bad'], cancelled: ['Cancelled', ''],
  draft: ['Planned', ''], queued: ['Waiting to start', ''], building: ['Being built', 'info'], testing: ['Being tested', 'info'], reviewing: ['Being reviewed', 'info'], waiting: ['Waiting for you', 'warn'],
  stuck: ['Stuck', 'bad'], accepted: ['Accepted', 'good'], rejected: ['Rejected', ''], stopped: ['Stopped', ''], undone: ['Undone', ''],
};

let status = null;
let runs = [];
let tab = 'tasks';
let oldServer = false;
const seenRuns = new Map();
const openState = new Map();

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'onclick') el.addEventListener('click', v);
    else if (k === 'data') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((x) => x !== null && x !== undefined && x !== false && x !== ''));
  return el;
}

function badge(key, extra = '') {
  const [label, tone] = STATUS[key] || [key, ''];
  return h('span', { class: `badge ${tone} ${extra}` }, label);
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(s)) return '';
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d < 14 ? `${d} ${d === 1 ? 'day' : 'days'} ago` : new Date(iso).toLocaleDateString();
}
const when = (iso) => iso ? h('time', { datetime: iso, title: new Date(iso).toLocaleString(), data: { ago: iso } }, ago(iso)) : '';
const elapsed = (iso) => { const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

function toast(msg, bad = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('bad', bad);
  clearTimeout(toast.t);
  toast.t = setTimeout(() => { el.textContent = ''; }, bad ? 8000 : 4000);
}

async function api(url, body, method) {
  const opts = body === undefined && !method ? {} : { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) };
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status}).`), { code: data.code, data });
  return data;
}

// Runs an action from a button: blocks double clicks and shows a problem instead of hiding it.
async function act(btn, fn) {
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try { await fn(); } catch (e) { toast(e instanceof TypeError ? 'Agent Hub is not answering.' : e.message, true); } finally { if (btn) btn.disabled = false; }
}

function ask(title, text, yes) {
  const box = $('confirmBox');
  $('confirmTitle').textContent = title;
  $('confirmText').textContent = text;
  $('confirmYes').textContent = yes;
  return new Promise((resolve) => {
    box.returnValue = '';
    box.addEventListener('close', () => resolve(box.returnValue === 'yes'), { once: true });
    box.showModal();
    $('confirmNo').focus();
  });
}
$('confirmNo').onclick = () => $('confirmBox').close();
$('confirmYes').onclick = () => $('confirmBox').close('yes');

// Redraws a list only when its data changed, and keeps opened sections and keyboard focus.
function draw(id, data, build) {
  const el = $(id);
  const sig = JSON.stringify(data);
  if (el.sig === sig) return;
  const sel = window.getSelection();
  if (el.sig && sel && !sel.isCollapsed && el.contains(sel.anchorNode)) return; // Someone is selecting text to copy. Try again later.
  el.sig = sig;
  const focusKey = el.contains(document.activeElement) ? document.activeElement.dataset.key : '';
  el.replaceChildren(...build().flat().filter(Boolean));
  if (focusKey) [...el.querySelectorAll('[data-key]')].find((n) => n.dataset.key === focusKey)?.focus({ preventScroll: true });
}

function fold(key, label, ...kids) {
  const d = h('details', {}, h('summary', { data: { key } }, label), ...kids);
  d.open = Boolean(openState.get(key));
  d.addEventListener('toggle', () => openState.set(key, d.open));
  return d;
}

function longText(key, text, cls = '') {
  const body = h('div', { class: `line pre ${cls}` }, text);
  if (text.length < 900 && text.split('\n').length < 12) return [body];
  const btn = h('button', { class: 'quiet', data: { key }, onclick: () => { openState.set(key, !openState.get(key)); show(); } });
  const show = () => { const open = Boolean(openState.get(key)); body.classList.toggle('clip', !open); btn.textContent = open ? 'Show less' : 'Show all'; btn.setAttribute('aria-expanded', open); };
  show();
  return [body, btn];
}

const empty = (text) => h('div', { class: 'empty' }, text);
const projectName = (id) => status?.projects.find((p) => p.id === id)?.name || '';

// ---------- Overview ----------
function attentionCard(a) {
  if (a.type === 'old_window') {
    const own = a.agent === 'web-dashboard';
    const who = a.clients?.length === 1 ? (APP_NAMES[a.clients[0]] || nameOf(a.agent)) : nameOf(a.agent);
    a = { ...a, title: own ? `This dashboard still runs Agent Hub ${a.version}` : `${a.count > 1 ? `${a.count} ${who} windows still run` : `${who} still runs`} Agent Hub ${a.version}`,
      detail: own ? `Version ${a.installed} is installed. Choose Restart in the Agent Hub menu near the clock.` : `Version ${a.installed} is installed. Close and reopen the app to use the new rules.` };
  }
  const bad = ['failed_call', 'sync_error', 'backup', 'settings'].includes(a.type);
  const buttons = [];
  const button = (key, label, fn) => buttons.push(h('button', { data: { key: `${key}-${a.run_id || a.conflict_id || a.task_id}` }, onclick: (e) => act(e.currentTarget, fn) }, label));
  if (a.run_id) {
    button('open', 'Open discussion', () => openTopic(a.topic));
    button('dismiss', 'Dismiss', async () => { await api(`/api/runs/${a.run_id}/dismiss`, {}); await refresh(); });
  }
  if (a.conflict_id) button('dismiss', 'Dismiss', async () => { await api(`/api/conflicts/${a.conflict_id}/dismiss`, {}); await refresh(); });
  if (a.task_id) {
    if (a.type !== 'blocked') button('copy', 'Copy takeover prompt', () => copyTakeover(a.task_id));
    button('show', 'Show task', () => showTask(a.task_id));
  }
  if (a.type === 'first_app' || (a.type === 'old_window' && a.agent !== 'web-dashboard')) button(`apps-${a.agent || ''}`, 'Open Apps', () => $('t-apps').click());
  const label = { waiting_handoff: 'Ready to take over', abandoned: 'Looks forgotten', expired_lease: 'Gone quiet', blocked: 'Blocked' }[a.type];
  return h('article', { class: `card attention ${bad ? 'err' : ''}` },
    h('div', { class: 'card-head' },
      h('div', {},
        h('div', {}, h('span', { class: 'title' }, a.title), label && h('span', { class: 'badge warn' }, label)),
        a.detail && (a.run_id && a.detail.length > 160
          ? [h('div', { class: 'line meta' }, when(a.at)), fold(`detail-${a.run_id}`, 'Details', h('div', { class: 'line meta pre' }, a.detail))]
          : h('div', { class: 'line meta' }, a.detail, ' · ', when(a.at))),
        a.conflict_id && conflictDetails(a.conflict_id)),
      h('div', { class: 'actions' }, buttons)));
}

function conflictDetails(id) {
  const box = h('div', { class: 'line' });
  const d = fold(`conf-${id}`, 'See both versions', box);
  const load = async () => {
    if (!d.open || box.childNodes.length) return;
    try {
      const c = (await api('/api/conflicts')).conflicts.find((x) => x.id === id);
      if (!c) return;
      const skip = /^(id|version|updated_at|updated_by_.*|created_at)$/;
      const keys = Object.keys(c.losing).filter((k) => !skip.test(k) && (!c.winning || (c.losing[k] ?? '') !== (c.winning[k] ?? '')) && c.losing[k] !== null && c.losing[k] !== '');
      box.replaceChildren(...keys.map((k) => h('div', { class: 'line' },
        h('div', { class: 'meta' }, k.replace(/_/g, ' ')),
        h('div', { class: 'pre' }, 'Lost: ', String(c.losing[k])),
        c.winning && h('div', { class: 'pre' }, 'Kept: ', String(c.winning[k] ?? '(empty)')))));
    } catch (e) { box.textContent = e.message; }
  };
  d.addEventListener('toggle', load);
  load();
  return d;
}

function runCard(r) {
  const turns = r.turns || [];
  const running = r.status === 'pending';
  const current = turns.find((t) => t.status === 'pending');
  const answered = turns.filter((t) => t.status === 'done').length;
  const what = r.kind === 'discussion' ? `Discussion: ${nameOf(r.target)}` : `${nameOf(r.target)} is answering`;
  return h('article', { class: 'card working' },
    h('div', { class: 'card-head' },
      h('div', {},
        h('div', {}, h('span', { class: 'title' }, what), badge(r.status)),
        h('div', { class: 'line' },
          r.cancel_requested ? 'Stopping…' : current ? `Waiting for ${nameOf(current.target)}${current.round ? `, round ${current.round}` : ''}` : 'Starting',
          turns.length ? ` · ${answered} ${answered === 1 ? 'answer' : 'answers'} so far` : ''),
        h('div', { class: 'line meta' }, `Topic: ${r.topic} · `, h('span', { data: { since: r.created_at } }, elapsed(r.created_at)))),
      running && !r.cancel_requested && h('button', {
        data: { key: `cancel-${r.id}` },
        onclick: (e) => act(e.currentTarget, async () => { await api(`/api/runs/${r.id}/cancel`, {}); await refresh(); }),
      }, 'Cancel')));
}

function workingCard(t) {
  const step = (t.steps || []).find((s) => s.status === 'in_progress')?.title || t.current_step;
  const done = (t.steps || []).filter((s) => s.status === 'done').length;
  const stale = !t.lease_active;
  return h('article', { class: `card working ${stale ? 'stale' : ''}` },
    h('div', {}, h('span', { class: 'title' }, t.title), stale && h('span', { class: 'badge' }, 'No recent updates')),
    step && h('div', { class: 'line' }, step, t.steps?.length ? h('span', { class: 'meta' }, ` · ${done} of ${t.steps.length} steps done`) : ''),
    h('div', { class: 'line meta' }, nameOf(t.owner_agent) || 'Nobody', t.owner_device ? ` on ${t.owner_device}` : '', ' · last update ', when(t.updated_at)));
}

function taskCard(t) {
  const btn = (key, label, fn) => h('button', { data: { key: `${key}-${t.id}` }, onclick: (e) => act(e.currentTarget, fn) }, label);
  const more = [];
  if (t.user_instruction) more.push(h('div', { class: 'quote' }, h('div', { class: 'meta' }, 'Your exact instruction'), h('div', { class: 'pre' }, t.user_instruction)));
  if (t.goal) more.push(h('div', { class: 'line pre' }, t.goal));
  if (t.steps?.length) more.push(h('ul', { class: 'steps' }, t.steps.map((s) => h('li', { class: s.status === 'done' ? 'done' : s.status === 'in_progress' ? 'now' : '' }, h('span', { class: 'sr-only' }, `${(STATUS[s.status] || ['To do'])[0]}: `), s.title))));
  more.push(h('div', { class: 'line meta' }, 'ID ', h('code', {}, t.id), ` · last changed by ${nameOf(t.updated_by_agent)} on ${t.updated_by_device}`));
  return h('article', { class: 'card', id: `task-${t.id}`, tabindex: '-1' },
    h('div', { class: 'card-head' },
      h('div', {},
        h('div', {}, h('span', { class: 'title' }, t.title), badge(t.status)),
        (t.blockers || []).length > 0 && h('div', { class: 'line' }, 'Blocked by: ', t.blockers.join(' · ')),
        t.next_action && h('div', { class: 'line next' }, 'Next: ', t.next_action),
        h('div', { class: 'line meta' }, [projectName(t.project_id), nameOf(t.owner_agent)].filter(Boolean).join(' · '), (t.project_id || t.owner_agent) ? ' · ' : '', 'updated ', when(t.updated_at))),
      h('div', { class: 'actions' },
        btn('copy', 'Copy takeover prompt', () => copyTakeover(t.id)),
        t.lease_active && btn('release', 'Release', () => release(t)),
        btn('done', 'Mark done', () => markDone(t)))),
    fold(`task-${t.id}`, 'Details', more));
}

function drawOverview() {
  const items = status.attention || [];
  $('attentionBox').classList.toggle('hidden', !items.length);
  draw('attentionList', items, () => {
    const cards = items.map(attentionCard);
    return cards.length > 4 ? [...cards.slice(0, 3), fold('attention-more', `Show ${cards.length - 3} more`, h('div', { class: 'list line' }, cards.slice(3)))] : cards;
  });

  const busy = status.active_tasks.filter((t) => t.status === 'in_progress');
  const live = busy.filter((t) => t.lease_active);
  const quiet = busy.filter((t) => !t.lease_active);
  const running = runs.filter((r) => r.status === 'pending');
  draw('workingList', [running.map(runSig), busy], () => [
    ...running.map(runCard), ...live.map(workingCard),
    !running.length && !live.length && empty('Nothing is being worked on right now. Agents show up here when they update a task.'),
    quiet.length > 0 && fold('quiet', `${quiet.length} started earlier without recent updates`, h('div', { class: 'list line' }, quiet.map(workingCard))),
  ]);

  draw('tasksList', [status.active_tasks, status.projects.map((p) => p.name)], () => status.active_tasks.length ? status.active_tasks.map(taskCard) : [empty('No open tasks.')]);
  const u = status.usage;
  $('countsLine').textContent = u ? `${u.calls_today} of ${u.daily_call_cap} agent calls used today` : '';
  $('callCost').textContent = u ? `${u.calls_left_today} agent calls left today` : '';
}
const runSig = ({ heartbeat_at: _h, turns, ...r }) => ({ ...r, turns: turns?.map(({ heartbeat_at: _x, ...t }) => t) });

async function copyTakeover(id) {
  const pkt = await api(`/api/tasks/${encodeURIComponent(id)}/packet`);
  await navigator.clipboard.writeText(pkt.markdown_prompt || '');
  toast('Takeover prompt copied. Paste it into another agent.');
}

async function markDone(t) {
  const held = t.lease_active ? ` ${nameOf(t.owner_agent)} is still working on it.` : '';
  if (!await ask('Mark this task as done?', `"${t.title}" will leave the open list.${held}`, 'Mark done')) return;
  await api(`/api/tasks/${encodeURIComponent(t.id)}`, { status: 'done', force: true, force_reason: 'Marked as done in the dashboard' }, 'PATCH');
  toast('Task marked as done.');
  await refresh();
}

async function release(t) {
  if (!await ask('Let another agent take this task?', `${nameOf(t.owner_agent)} currently holds "${t.title}". If it is still working, two agents could end up on the same task.`, 'Release')) return;
  await api(`/api/tasks/${encodeURIComponent(t.id)}`, { status: 'todo', force: true, force_reason: 'Released in the dashboard' }, 'PATCH');
  toast('Released. Any agent can take it now.');
  await refresh();
}

function showTask(id) {
  openState.set(`task-${id}`, true);
  $('tasksList').sig = '';
  drawOverview();
  const el = $(`task-${id}`);
  if (!el) return toast('That task is further down the list than this page shows.');
  el.scrollIntoView({ block: 'center' });
  el.focus({ preventScroll: true });
}

// ---------- Discussions ----------
function messageBlock(m) {
  return h('div', {},
    h('div', { class: 'card-head' },
      h('div', {}, h('span', { class: 'title' }, nameOf(m.from_agent)), h('span', { class: 'meta' }, ` to ${nameOf(m.to_agent)}`),
        m.kind === 'error' && h('span', { class: 'badge bad' }, 'Problem'), m.kind === 'decision' && h('span', { class: 'badge good' }, 'Outcome')),
      h('div', { class: 'meta' }, when(m.created_at))),
    longText(`msg-${m.id}`, m.body));
}

function drawMessages(list) {
  draw('messagesList', [list, $('topicFilter').value], () => {
    if (!list.length) return [empty('No messages here yet.')];
    const byId = new Map(list.map((m) => [m.id, m]));
    const rootOf = (m) => { const seen = new Set(); while (m.reply_to_id && byId.has(m.reply_to_id) && !seen.has(m.id)) { seen.add(m.id); m = byId.get(m.reply_to_id); } return m; };
    const threads = new Map();
    for (const m of list) { const r = rootOf(m); if (!threads.has(r.id)) threads.set(r.id, []); if (r !== m) threads.get(r.id).push(m); } // Newest activity first.
    return [...threads].map(([id, replies]) => h('article', { class: 'card' },
      !$('topicFilter').value && h('div', {}, h('button', { class: 'quiet', data: { key: `topic-${id}` }, 'aria-label': `Show topic ${byId.get(id).topic}`, onclick: () => openTopic(byId.get(id).topic) }, `# ${byId.get(id).topic}`)),
      messageBlock(byId.get(id)),
      replies.length > 0 && h('div', { class: 'replies' }, replies.reverse().map(messageBlock))));
  });
}

async function loadBoard() {
  const topic = $('topicFilter').value;
  const [msgs, topics] = await Promise.all([
    api(`/api/messages?limit=100&topic=${encodeURIComponent(topic)}`),
    oldServer ? null : api('/api/topics'),
  ]);
  const names = topics ? topics.topics : [...new Set(msgs.messages.map((m) => m.topic))].map((t) => ({ topic: t }));
  if (topic && !names.some((t) => t.topic === topic)) names.push({ topic });
  setOptions($('topicFilter'), [['', 'All topics'], ...names.map((t) => [t.topic, t.count ? `${t.topic} (${t.count})` : t.topic])]);
  setOptions($('topicNames'), names.map((t) => [t.topic, t.topic]));
  if ($('topicFilter').value === topic) drawMessages(msgs.messages);
}

async function openTopic(topic) {
  const sel = $('topicFilter');
  if (![...sel.options].some((o) => o.value === topic)) sel.append(h('option', { value: topic }, topic));
  sel.value = topic;
  if (tab !== 'board') await selectTab('board'); else await loadBoard();
  sel.scrollIntoView({ block: 'center' });
}

function setOptions(el, pairs) {
  const sig = JSON.stringify(pairs);
  if (el.sig === sig || document.activeElement === el) return;
  el.sig = sig;
  const keep = el.value;
  el.replaceChildren(...pairs.map(([v, label]) => h('option', { value: v }, label)));
  if (keep !== undefined && pairs.some(([v]) => v === keep)) el.value = keep;
}

let agentsLoaded = false;
async function loadAgents() {
  if (agentsLoaded) return;
  const { agents } = await api('/api/agents');
  agentsLoaded = true;
  const missing = Object.keys(agents).filter((a) => !agents[a].available);
  $('agentsLine').textContent = missing.length ? `Not available on this PC: ${missing.map(nameOf).join(', ')}` : '';
  for (const o of $('msgTarget').options) if (missing.includes(o.value)) o.disabled = true;
  for (const c of document.querySelectorAll('.disc-agent')) if (missing.includes(c.value)) { c.checked = false; c.disabled = true; }
}

async function startCall(url, body, input) {
  toast('Started.');
  const res = await api(url, { ...body, background: true });
  if (res.ok === false) throw new Error(res.error || 'That did not work.');
  input.value = '';
  await refresh();
}

$('formMsg').onsubmit = (e) => {
  e.preventDefault();
  act($('btnPostMsg'), async () => {
    await api('/api/messages', { topic: $('msgTopic').value.trim() || 'general', to_agent: $('msgTarget').value, project_slug: $('msgProj').value || undefined, from_agent: 'user', kind: 'chat', body: $('msgBody').value.trim() });
    $('msgBody').value = '';
    toast('Posted.');
    await refresh();
  });
};
$('btnSummon').onclick = (e) => {
  if (!$('formMsg').reportValidity()) return;
  if ($('msgTarget').value === 'all') { toast('Choose which agent should answer.', true); $('msgTarget').focus(); return; }
  act(e.currentTarget, () => startCall('/api/summon', { target: $('msgTarget').value, topic: $('msgTopic').value.trim() || 'general', project_slug: $('msgProj').value || undefined, from_agent: 'user', prompt: $('msgBody').value.trim() }, $('msgBody')));
};
$('formDiscuss').onsubmit = (e) => {
  e.preventDefault();
  const agents = [...document.querySelectorAll('.disc-agent:checked')].map((x) => x.value);
  if (agents.length < 2) return toast('Choose at least 2 agents.', true);
  act(e.submitter, () => startCall('/api/discuss', {
    agents, topic: $('discTopic').value.trim() || 'consensus', project_slug: $('discProj').value || undefined, from_agent: 'user',
    max_rounds: Number($('discMaxRounds').value), mode: $('discMode').value, blind: $('discBlind').checked, max_words: Number($('discMaxWords').value),
    chairman: $('discChairman').value || undefined, prompt: $('discPrompt').value.trim(),
  }, $('discPrompt')));
};
$('topicFilter').onchange = () => act(null, loadBoard);

// ---------- Jobs ----------
let jobInfo = null;
const agentLabel = (id) => jobInfo?.agents.find((a) => a.id === id)?.name || nameOf(id);
const num = (n) => Number(n || 0).toLocaleString('en-US');
const jobAct = (e, id, action, done) => act(e.currentTarget, async () => {
  const { job } = await api(`/api/jobs/${id}/${action}`, {});
  toast(action === 'accept' && job.status !== 'accepted' ? job.message : done);
  await refresh();
});

function jobCard(j) {
  const working = ['queued', 'building', 'testing', 'reviewing'].includes(j.status);
  const btn = (label, onclick, cls = '') => h('button', { class: cls, data: { key: `${label}-${j.id}` }, onclick }, label);
  const buttons = [
    j.status === 'waiting' && btn('Accept', (e) => jobAct(e, j.id, 'accept', 'Accepted. It is in your project now.'), 'primary'),
    j.status === 'stuck' && btn('Try again', (e) => jobAct(e, j.id, 'retry', 'Trying again.')),
    ['waiting', 'stuck'].includes(j.status) && btn('Reject', (e) => jobAct(e, j.id, 'reject', 'Rejected. Your project was not changed.')),
    working && btn('Stop', (e) => jobAct(e, j.id, 'stop', 'Stopped. Your project was not changed.')),
    j.status === 'accepted' && btn('Undo', async (e) => { const b = { currentTarget: e.currentTarget }; if (await ask('Take this change back out?', 'This adds a new commit to your project that reverses the job.', 'Undo')) jobAct(b, j.id, 'undo', 'Undone.'); }),
    j.changed && btn('See changes', (e) => act(e.currentTarget, async () => {
      $('diffTitle').textContent = j.title;
      $('diffText').replaceChildren(...(await api(`/api/jobs/${j.id}/diff`)).diff.split('\n').map((l) => h('span', { class: /^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : '' }, `${l}\n`)));
      $('diffBox').showModal();
    })),
  ];
  const who = [j.builder && `Built by ${agentLabel(j.builder)}`, j.reviewer && `reviewed by ${agentLabel(j.reviewer)}`].filter(Boolean).join(', ');
  const spent = j.spent.map((s) => h('div', { class: 'line meta' }, `${agentLabel(s.agent)}, ${s.role}: ${num(s.fresh + s.out)} tokens (${num(s.cached)} more were reused)`));
  return h('article', { class: `card ${working && j.status !== 'queued' ? 'working' : j.status === 'waiting' ? 'attention' : j.status === 'stuck' ? 'attention err' : ''}` },
    h('div', { class: 'card-head' },
      h('div', {}, h('span', { class: 'title' }, j.title), badge(j.status),
        working && j.activity && h('div', { class: 'line' }, j.activity),
        j.message && h('div', { class: 'line pre' }, j.message),
        ['draft', 'queued'].includes(j.status) && (j.after || j.start_at) && h('div', { class: 'line' }, [j.after && `Starts after "${j.after.title}"`, j.start_at && `${j.after ? 'not' : 'Not'} before ${new Date(j.start_at).toLocaleString()}`].filter(Boolean).join(', ')),
        j.status === 'waiting' && j.after?.status === 'waiting' && h('div', { class: 'line' }, `Builds on "${j.after.title}". Accept that one first.`),
        j.status === 'waiting' && h('div', { class: 'line' }, j.test_state === 'passed' ? 'All tests passed and the review approved it.' : 'Not tested. The review approved it.',
          j.changed && ` ${j.changed.files.length} ${j.changed.files.length === 1 ? 'file' : 'files'}, ${j.changed.lines} ${j.changed.lines === 1 ? 'line' : 'lines'}.`),
        h('div', { class: 'line meta' }, who || 'The agents are chosen when it starts', j.builds > 1 && ` · ${j.builds} tries`, j.tokens > 0 && ` · ${num(j.tokens)} tokens`, j.tokens_unknown && ' · one app did not report its tokens', ' · ', when(j.updated_at))),
      h('div', { class: 'actions' }, buttons)),
    fold(`job-${j.id}`, 'Details', h('div', { class: 'line pre' }, j.request), spent, h('button', { class: 'quiet', data: { key: `log-${j.id}` }, onclick: (e) => act(e.currentTarget, async () => {
      const { job } = await api(`/api/jobs/${j.id}`);
      $('diffTitle').textContent = j.title;
      $('diffText').replaceChildren(...job.events.filter((x) => x.text).map((x) => h('span', {}, `${new Date(x.at).toLocaleTimeString()}  ${x.agent ? `${agentLabel(x.agent)}: ` : ''}${x.text}\n\n`)));
      $('diffBox').showModal();
    }) }, 'Everything that happened')));
}

function trialRow(a) {
  const t = a.trial;
  const text = a.running ? ['Trial running', 'info'] : !t ? ['Trial not run yet', ''] : t.ok ? ['Passed the trial', 'good'] : t.not_run ? ['Trial not run yet', ''] : ['Failed the trial', 'bad'];
  return h('div', { class: 'card-head' },
    h('div', {}, h('span', { class: 'title' }, a.name), h('span', { class: `badge ${text[1]}` }, text[0]), !a.running && t?.reason && h('div', { class: 'line meta' }, t.reason), t?.ok && h('div', { class: 'line meta' }, t.way === 'text' ? 'Builds by text: the hub makes its edits.' : 'Edits files directly.')),
    h('button', { disabled: a.running, data: { key: `trial-${a.id}` }, onclick: (e) => act(e.currentTarget, async () => { await api(`/api/jobs/trial/${a.id}`, {}); toast('Trial started.'); await refresh(); }) }, 'Run trial'));
}

async function loadJobs() {
  if (oldServer) return;
  jobInfo = await api('/api/jobs');
  const ready = jobInfo.agents.filter((a) => a.trial?.ok);
  $('jobsLine').textContent = ready.length < 2 ? 'At least 2 agents have to pass the trial first' : '';
  document.querySelectorAll('.job-agents').forEach((el) => setOptions(el, [['', 'Take turns'], ...ready.map((a) => [a.id, a.name])]));
  const { jobs, hold, options, summary: s } = jobInfo;
  const planned = jobs.filter((j) => j.status === 'draft').reverse();
  const queued = jobs.some((j) => j.status === 'queued');
  setOptions($('jobAfter'), [['', 'No'], ...jobs.filter((j) => !['draft', 'rejected', 'stopped', 'undone', 'accepted'].includes(j.status)).map((j) => [j.id, j.title])]);
  if (!$('formJobOptions').contains(document.activeElement)) { $('optParallel').value = options.parallel; $('optTokens').value = options.night_tokens; }
  draw('jobsHold', [hold, options.paused, queued], () => (options.paused || (hold && queued) ? [h('article', { class: 'card attention err' }, h('div', { class: 'card-head' }, h('div', {}, h('span', { class: 'title' }, 'No new jobs are started'), h('div', { class: 'line' }, hold)),
    options.paused && h('button', { data: { key: 'resume' }, onclick: (e) => act(e.currentTarget, async () => { await api('/api/jobs/options', { resume: true }); toast('Jobs go on.'); await refresh(); }) }, 'Go on')))] : []));
  const part = (label, list, why) => list.length > 0 && h('div', { class: 'line' }, h('b', {}, `${label}: `), list.map((j) => (why && j.why ? `${j.title} (${j.why.split('\n')[0].replace(/[.:]$/, '')})` : j.title)).join(', '));
  draw('jobsSummary', s, () => (s.accepted.length + s.waiting.length + s.stuck.length + s.stopped.length > 1 ? [h('article', { class: 'card' }, h('span', { class: 'title' }, `The last ${s.hours} hours`),
    part('Waiting for you', s.waiting), part('Stuck', s.stuck, true), part('Accepted', s.accepted), part('Stopped', s.stopped, true),
    h('div', { class: 'line meta' }, `${s.left} still to start · ${num(s.tokens)} tokens`))] : []));
  draw('planList', planned, () => [...new Set(planned.map((j) => j.plan))].map((plan) => {
    const mine = planned.filter((j) => j.plan === plan);
    const decide = (what, done) => (e) => act(e.currentTarget, async () => { await api(`/api/jobs/plan/${plan}/${what}`, {}); toast(done); await refresh(); });
    return h('article', { class: 'card attention' }, h('div', { class: 'card-head' },
      h('div', {}, h('span', { class: 'title' }, `Plan with ${mine.length} ${mine.length === 1 ? 'job' : 'jobs'}`), h('div', { class: 'line meta' }, `Made by ${nameOf(mine[0].created_by)}. Nothing starts until you press Start.`)),
      h('div', { class: 'actions' }, h('button', { class: 'primary', data: { key: `start-${plan}` }, onclick: decide('start', 'Started.') }, 'Start'), h('button', { data: { key: `discard-${plan}` }, onclick: decide('discard', 'Discarded.') }, 'Discard'))),
    h('ol', {}, mine.map((j) => h('li', {}, fold(`plan-${j.id}`, j.title, h('div', { class: 'line pre' }, j.request)), j.after && h('div', { class: 'meta' }, `After "${j.after.title}"`)))));
  }));
  const shown = jobs.filter((j) => j.status !== 'draft');
  draw('jobsList', shown, () => shown.length ? shown.map(jobCard) : [empty('No jobs yet.')]);
  draw('trialList', jobInfo.agents, () => jobInfo.agents.map(trialRow));
}
function showJobSettings() {
  const s = jobInfo?.settings.find((x) => x.slug === $('setProject').value);
  $('setTest').value = s?.test_command || '';
  $('setAuto').checked = Boolean(s?.auto_accept);
  $('setSame').checked = Boolean(s?.same_time);
}
$('setProject').onchange = showJobSettings;
$('formJobSettings').onsubmit = (e) => {
  e.preventDefault();
  if (!$('setProject').value) return toast('Choose a project.', true);
  act(e.submitter, async () => {
    await api('/api/jobs/settings', { project: $('setProject').value, test_command: $('setTest').value, auto_accept: $('setAuto').checked, same_time: $('setSame').checked });
    toast('Saved.');
    await refresh();
  });
};
$('formJobOptions').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    await api('/api/jobs/options', { parallel: $('optParallel').value, night_tokens: $('optTokens').value });
    e.submitter.blur();
    toast('Saved.');
    await refresh();
  });
};
$('formJob').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    await api('/api/jobs', { request: $('jobRequest').value.trim(), project_slug: $('jobProject').value, files: $('jobFiles').value.split(',').map((x) => x.trim()).filter(Boolean), builder: $('jobBuilder').value, reviewer: $('jobReviewer').value, agent: 'user',
      after_job: $('jobAfter').value, start_at: $('jobStart').value && new Date($('jobStart').value).toISOString(), pass_on: $('jobPass').checked });
    $('jobStart').value = '';
    $('jobRequest').value = '';
    $('jobFiles').value = '';
    toast('Job added.');
    await refresh();
  });
};
$('diffClose').onclick = () => $('diffBox').close();

// ---------- Memory, projects, history ----------
async function loadMemories() {
  const { memories } = await api(`/api/memories?q=${encodeURIComponent($('memSearch').value.trim())}`);
  draw('memoriesList', memories, () => memories.length ? memories.map((m) => h('article', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {}, h('span', { class: 'title' }, m.title), h('span', { class: 'badge' }, m.category)),
      h('button', {
        data: { key: `del-${m.id}` },
        'aria-label': `Delete ${m.title}`,
        onclick: (e) => act(e.currentTarget, async () => {
          if (!await ask('Delete this memory?', `"${m.title}" will be removed for every agent and device.`, 'Delete')) return;
          await api(`/api/memories/${encodeURIComponent(m.id)}`, undefined, 'DELETE');
          toast('Deleted.');
          await loadMemories();
        }),
      }, 'Delete')),
    longText(`mem-${m.id}`, m.content),
    h('div', { class: 'line meta' }, `Saved by ${nameOf(m.source_agent)} on ${m.source_device} · `, when(m.updated_at)))) : [empty('Nothing found.')]);
}

function drawProjects() {
  draw('projectsList', status.projects, () => status.projects.length ? status.projects.map((p) => h('article', { class: 'card' },
    h('div', {}, h('span', { class: 'title' }, p.name), h('span', { class: 'badge' }, p.status)),
    p.summary && h('div', { class: 'line' }, p.summary),
    h('div', { class: 'line meta' }, p.repo_url || 'Only on this PC'),
    (p.device_paths || []).map((d) => h('div', { class: 'line meta' }, `${d.device_id}: `, h('code', {}, d.local_path))))) : [empty('No projects yet.')]);
}

// ---------- Apps ----------
const APP_TONE = { connected: 'good', restart: 'warn', broken: 'bad', unknown: 'warn', starting: 'info', not_set_up: 'info' };

function confirmSetup(p, name) {
  $('setupTitle').textContent = p.action === 'update' ? `Correct the settings of ${name}?` : `Set up ${name} for Agent Hub?`;
  $('setupText').textContent = [`This changes ${p.path}.`, p.shared, p.message].filter(Boolean).join(' ');
  $('setupDiff').textContent = p.diff;
  $('setupYes').textContent = p.action === 'update' ? 'Correct' : 'Set up';
  const box = $('setupBox');
  return new Promise((resolve) => {
    box.returnValue = '';
    box.addEventListener('close', () => resolve(box.returnValue === 'yes'), { once: true });
    box.showModal();
    $('setupNo').focus();
  });
}
$('setupNo').onclick = () => $('setupBox').close();
$('setupYes').onclick = () => $('setupBox').close('yes');

function appCard(c) {
  const btn = (key, label, fn, cls) => h('button', { class: cls, data: { key: `${key}-${c.id}` }, onclick: (e) => act(e.currentTarget, async () => { try { await fn(); } finally { await loadApps(); } }) }, label);
  const connect = async () => {
    const p = await api(`/api/setup/${c.file}/preview`, {});
    if (!p.diff) { toast(p.message, p.action === 'refuse'); return; }
    if (!await confirmSetup(p, c.name)) return;
    const done = await api(`/api/setup/${c.file}/apply`, { sha: p.sha });
    toast(done.message);
  };
  const back = async () => {
    if (!await ask(`Undo the setup of ${c.name}?`, `${c.path} goes back to how it was before. If you changed something else in it since then, only the Agent Hub entry is put back. ${c.shared}`.trim(), 'Undo setup')) return;
    toast((await api(`/api/setup/${c.undo.id}/undo`, {})).message);
  };
  const test = async () => { const r = await api(`/api/setup/${c.file}/check`, {}); toast(r.ok ? `${r.message} The app itself was not tested.` : r.message, !r.ok); };
  const call = c.last_call;
  const facts = [
    ['Settings file', h('code', {}, c.path)],
    c.shared && ['Shared', c.shared],
    c.says && ['Calls itself', `${c.says}${c.app_version ? ` ${c.app_version}` : ''}${c.started_by ? `, started by ${c.started_by}` : ''}`],
    c.hub_version && ['Agent Hub version', c.hub_version],
    c.last_call !== null || ['codex-cli', 'claude-code', 'agy', 'grok-cli', 'gemini-cli'].includes(c.id) ? ['Signed in', !call || call.signed_in === null ? 'Not known. The hub does not test this, because it would use tokens.' : [call.signed_in ? 'Yes, when it was last called ' : 'No, when it was last called ', when(call.at)]] : null,
    c.check && ['Last test', [c.check.message, ' ', when(c.check.at)]],
  ].filter(Boolean);
  return h('article', { class: `card ${c.state === 'restart' ? 'attention' : c.state === 'broken' ? 'attention err' : ''}` },
    h('div', {}, h('span', { class: 'title' }, c.name), h('span', { class: `badge ${APP_TONE[c.state] || ''}` }, c.label)),
    h('div', { class: 'line' }, c.detail),
    c.next && h('div', { class: 'line next' }, 'Next: ', c.next),
    c.hint && h('div', { class: 'line meta' }, c.hint),
    c.state === 'closed' && c.last_seen && h('div', { class: 'line meta' }, 'Last open ', when(c.last_seen)),
    (c.setup || c.undo || c.can_check) && h('div', { class: 'actions line' },
      c.setup && btn('setup', c.setup === 'add' ? 'Set up' : 'Correct settings', connect, 'primary'),
      c.can_check && btn('check', 'Test settings', test),
      c.undo && btn('undo', 'Undo setup', back)),
    fold(`app-${c.id}`, 'Details', h('dl', { class: 'facts' }, facts.flatMap(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]))));
}

async function loadApps() {
  const { version, clients, unknown } = await api('/api/clients');
  const here = clients.filter((c) => c.state !== 'not_found');
  const gone = clients.filter((c) => c.state === 'not_found');
  $('appsLine').textContent = `${here.filter((c) => c.state === 'connected').length} of ${here.length} connected now · Agent Hub ${version}`;
  draw('appsList', [here, unknown], () => [
    ...here.map(appCard),
    ...unknown.map((u) => h('article', { class: 'card attention' },
      h('div', {}, h('span', { class: 'title' }, u.maybe.length ? u.maybe.join(' or ') : 'Unknown app'), h('span', { class: 'badge warn' }, u.old ? 'Restart needed' : 'Not verified')),
      h('div', { class: 'line' }, u.maybe.length ? 'Something uses Agent Hub, but it does not say which of these it is, so neither counts as connected.' : `${u.says ? `An app that calls itself "${u.says}"` : 'An app'} uses Agent Hub${u.started_by ? `, started by ${u.started_by}` : ''}. The hub does not know this app, so it does not count as connected.`),
      u.old && h('div', { class: 'line next' }, `Next: It uses ${u.hub_version ? `Agent Hub ${u.hub_version}` : 'an older Agent Hub'}. Close that app completely and open it again.`))),
    !here.length && !unknown.length && empty('No agent app was found on this PC. Install one, for example Codex, Claude Code, Antigravity or Grok Build.'),
  ]);
  draw('appsMissing', gone.map((c) => c.name), () => gone.length ? [h('p', { class: 'meta' }, `Not found on this PC: ${gone.map((c) => c.name).join(', ')}.`)] : []);
}

// The files an agent changed when it was called, with a way back.
function restoreBlock(r) {
  const p = r.restore;
  if (!p || r.status === 'pending' || (p.state !== 'open' && !p.files.length)) return null;
  const back = p.state !== 'restored';
  const move = async () => {
    const list = p.files.length ? p.files.slice(0, 12).map((f) => f.path).join(', ') + (p.files.length > 12 ? ` and ${p.files.length - 12} more` : '') : 'All files changed since this call started';
    const text = back ? `${list} will go back to how they were before this call. Files that were changed again later are left alone.` : `${list} will get the changes from this call again. Files that were changed since are left alone.`;
    if (!await ask(back ? 'Put these files back?' : 'Bring these changes back?', p.note ? `${text} ${p.note}` : text, back ? 'Put back' : 'Bring back')) return;
    const res = await api(`/api/runs/${encodeURIComponent(r.id)}/files`, { to: back ? 'before' : 'after' });
    const said = [`${res.done.length} ${res.done.length === 1 ? 'file' : 'files'} ${back ? 'put back' : 'changed again'}.`];
    if (res.left.length) said.push(`Left alone because of later changes: ${res.left.join(', ')}.`);
    if (res.failed.length) said.push(`Could not be written: ${res.failed.join(', ')}.`);
    toast(said.join(' '), res.left.length + res.failed.length > 0);
    await loadLogs();
  };
  const word = { added: 'New', deleted: 'Deleted', changed: 'Changed' };
  return h('div', { class: 'line' },
    p.files.length > 0 && fold(`files-${r.id}`, `${p.files.length} ${p.files.length === 1 ? 'file' : 'files'} changed${back ? '' : ', then put back'}`,
      h('div', { class: 'line' }, p.files.map((f) => h('div', { class: 'line meta' }, `${word[f.status]}: `, h('code', {}, f.path)))), p.note && h('div', { class: 'line meta' }, p.note)),
    h('div', { class: 'actions line' }, h('button', { data: { key: `restore-${r.id}` }, onclick: (e) => act(e.currentTarget, move) }, back ? 'Put files back' : 'Bring changes back')));
}

async function loadLogs() {
  const [{ logs }, history] = await Promise.all([api('/api/logs'), oldServer ? { runs: [] } : api('/api/runs?limit=30')]);
  draw('runsList', history.runs.map(runSig), () => history.runs.length ? history.runs.map((r) => h('article', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {}, h('span', { class: 'title' }, r.kind === 'discussion' ? `Discussion: ${nameOf(r.target)}` : nameOf(r.target)), badge(r.status),
        r.message && h('div', { class: 'line' }, r.message),
        h('div', { class: 'line meta' }, when(r.created_at), r.elapsed_ms ? ` · took ${Math.round(r.elapsed_ms / 1000)} s` : '')),
      h('button', { class: 'quiet', data: { key: `run-${r.id}` }, onclick: () => act(null, () => openTopic(r.topic)) }, `# ${r.topic}`)),
    restoreBlock(r))) : [empty('No calls yet.')]);
  draw('logsList', logs, () => logs.length ? logs.map((l) => h('article', { class: 'card' },
    h('div', {}, h('span', { class: 'title' }, l.summary), h('span', { class: 'badge' }, l.kind)),
    h('div', { class: 'line meta' }, `${nameOf(l.agent)} on ${l.device} · `, when(l.created_at)),
    l.output_snippet && fold(`log-${l.id}`, 'Output', h('pre', {}, l.output_snippet)))) : [empty('No work logged yet.')]);
}

$('formSearch').onsubmit = (e) => { e.preventDefault(); act(e.submitter, loadMemories); };
$('formMem').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    const r = await api('/api/memories', { title: $('newMemTitle').value.trim(), content: $('newMemContent').value.trim(), category: $('newMemCat').value, project_slug: $('newMemProj').value || undefined });
    $('newMemTitle').value = '';
    $('newMemContent').value = '';
    toast(r.redacted?.length ? 'Saved. A password or key in it was hidden.' : 'Saved.');
    await loadMemories();
  });
};
$('formTask').onsubmit = (e) => {
  e.preventDefault();
  act(e.submitter, async () => {
    await api('/api/tasks', { title: $('newTaskTitle').value.trim(), project_slug: $('newTaskProject').value || undefined, next_action: $('newTaskNext').value.trim(), user_instruction: $('newTaskWords').value.trim() || undefined, status: 'todo', agent: 'user' });
    for (const id of ['newTaskTitle', 'newTaskNext', 'newTaskWords']) $(id).value = '';
    toast('Task created.');
    await refresh();
  });
};

// ---------- Refreshing ----------
let refreshing = null;
let lastOk = 0;
function refresh() {
  if (!refreshing) refreshing = doRefresh().finally(() => { refreshing = null; });
  return refreshing;
}

async function doRefresh() {
  try {
    const st = await api('/api/status');
    oldServer = !st.usage;
    const next = oldServer ? [] : (await api('/api/runs?limit=20')).runs;
    status = st;
    announceFinished(next);
    runs = next;
    lastOk = Date.now();
  } catch (e) {
    $('liveDot').classList.add('off');
    banner(e instanceof TypeError ? 'Agent Hub is not answering. This page will keep trying. Anything you typed is still here.' : e.message);
    return;
  }
  $('liveDot').classList.remove('off');
  banner(oldServer ? 'This page is newer than the running Agent Hub. The basics still work, but alerts, live progress, cancelling and call limits need Agent Hub to be restarted.' : '');
  $('hdrMeta').textContent = [`This PC: ${status.device.deviceId}`, status.sync_config?.enabled ? `GitHub sync ${/error/i.test(status.last_sync_status) ? 'has a problem' : 'on'}` : 'GitHub sync off'].join(' · ');
  const projects = [['', 'None'], ...status.projects.map((p) => [p.slug, p.name])];
  $('wordsField').classList.toggle('hidden', oldServer); // An older server would drop this text without saying so.
  document.querySelectorAll('select.projects').forEach((el) => setOptions(el, projects));
  drawOverview();
  await loadJobs();
  const running = runs.filter((r) => r.status === 'pending');
  draw('boardRuns', running.map(runSig), () => running.map(runCard));
  await loadTab();
  tick();
}

function announceFinished(next) {
  for (const r of next) {
    if (seenRuns.get(r.id) === 'pending' && r.status !== 'pending') {
      const failed = !['done', 'cancelled'].includes(r.status);
      toast(r.message || (r.kind === 'discussion' ? 'The discussion has finished.' : `${nameOf(r.target)} has answered.`), failed);
    }
    seenRuns.set(r.id, r.status);
  }
}

function banner(text) {
  if ($('banner').textContent !== text) $('banner').textContent = text;
  $('banner').classList.toggle('hidden', !text);
}

async function loadTab() {
  if (!status) return;
  try {
    if (tab === 'apps') await loadApps();
    if (tab === 'board') await Promise.all([loadBoard(), loadAgents()]);
    if (tab === 'memories') await loadMemories();
    if (tab === 'logs') await loadLogs();
    if (tab === 'projects') drawProjects();
  } catch (e) { toast(e instanceof TypeError ? 'Agent Hub is not answering.' : e.message, true); }
}

const tabs = [...document.querySelectorAll('nav [role="tab"]')];
async function selectTab(name, focus = false) {
  tab = name;
  for (const b of tabs) {
    const on = b.dataset.tab === name;
    b.setAttribute('aria-selected', on);
    b.tabIndex = on ? 0 : -1;
    $(`tab-${b.dataset.tab}`).classList.toggle('hidden', !on);
    if (on && focus) b.focus();
    if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  await loadTab();
}
for (const [i, b] of tabs.entries()) {
  b.onclick = () => selectTab(b.dataset.tab);
  b.onkeydown = (e) => {
    const to = { ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    selectTab(tabs[to].dataset.tab, true);
  };
}

function tick() {
  document.querySelectorAll('[data-ago]').forEach((el) => { const t = ago(el.dataset.ago); if (el.textContent !== t) el.textContent = t; });
  document.querySelectorAll('[data-since]').forEach((el) => { el.textContent = elapsed(el.dataset.since); });
  if (lastOk) $('updatedAt').textContent = Date.now() - lastOk < 15000 ? 'Up to date' : `Last updated ${ago(new Date(lastOk).toISOString())}`;
}

$('btnRefresh').onclick = (e) => act(e.currentTarget, refresh);
$('btnSync').onclick = (e) => act(e.currentTarget, async () => {
  toast('Syncing…');
  await api('/api/sync', { mode: 'both' }).then(() => toast('Synced.'), (err) => { throw new Error(err.data?.pull?.error || err.data?.push?.error || err.message); });
  await refresh();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

(async function loop() {
  if (!document.hidden) await refresh();
  setTimeout(loop, runs.some((r) => r.status === 'pending') || jobInfo?.jobs.some((j) => ['building', 'testing', 'reviewing'].includes(j.status)) ? 2000 : 5000); // Faster while an agent is answering.
})();
setInterval(tick, 1000);
