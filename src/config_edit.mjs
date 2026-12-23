// Reads and changes only the agent-hub entry in an app's settings file. Everything else in the file stays byte for byte the same.
// A file that is not understood completely is never changed.
export class ConfigError extends Error {
  constructor(code, message) { super(message); this.code = code; } // malformed | unusual
}
const bad = (message) => { throw new ConfigError('malformed', message); };
const odd = (message) => { throw new ConfigError('unusual', message); };
const NAME = 'agent-hub';
const eolOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');
const splice = (text, edits) => edits.sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);

// ---------- JSON ----------
function parseJson(text) {
  const body = text.replace(/^\uFEFF/, '');
  if (!body.trim()) return null;
  let root;
  try { root = JSON.parse(body); } catch { bad('It is not valid JSON.'); }
  if (!root || typeof root !== 'object' || Array.isArray(root)) bad('It does not hold a JSON object.');
  return root;
}

const skipSpace = (text, i) => { while (/\s|\uFEFF/.test(text[i] || '')) i += 1; return i; };
function skipString(text, i) {
  for (i += 1; text[i] !== '"'; i += 1) if (text[i] === '\\') i += 1;
  return i + 1;
}
function skipValue(text, i) {
  if (text[i] === '"') return skipString(text, i);
  if (text[i] !== '{' && text[i] !== '[') { while (i < text.length && !/[\s,}\]]/.test(text[i])) i += 1; return i; }
  let depth = 0;
  do {
    if (text[i] === '"') { i = skipString(text, i); continue; }
    if (text[i] === '{' || text[i] === '[') depth += 1;
    if (text[i] === '}' || text[i] === ']') depth -= 1;
    i += 1;
  } while (depth);
  return i;
}
// The members of the object that starts at `open`. The text was checked with JSON.parse before.
function members(text, open) {
  const list = [];
  let i = skipSpace(text, open + 1);
  while (text[i] !== '}') {
    const start = i;
    i = skipString(text, i);
    const key = JSON.parse(text.slice(start, i));
    const value = skipSpace(text, skipSpace(text, i) + 1);
    const end = skipValue(text, value);
    list.push({ key, start, value, end });
    i = skipSpace(text, end);
    if (text[i] === ',') i = skipSpace(text, i + 1);
  }
  return { open, close: i, list };
}
function only(list, key) {
  const found = list.filter((m) => m.key === key);
  if (found.length > 1) odd(`It has "${key}" more than once.`);
  return found[0] || null;
}
function findJson(text) {
  if (!parseJson(text)) return { root: null, servers: null, entry: null };
  const root = members(text, skipSpace(text, 0));
  const m = only(root.list, 'mcpServers');
  if (m && text[m.value] !== '{') odd('Its "mcpServers" is not a list of servers.');
  const servers = m ? members(text, m.value) : null;
  return { root, servers, entry: servers ? only(servers.list, NAME) : null };
}

const lineIndent = (text, i) => text.slice(text.lastIndexOf('\n', i - 1) + 1, i).match(/^[ \t]*/)[0];
// Writes one member of the object that `find` returns. A value that is already right keeps the way the user wrote it.
function setMember(text, find, key, value) {
  const box = find(text);
  const eol = eolOf(text);
  const outer = lineIndent(text, box.open);
  const [first, last] = [box.list[0], box.list.at(-1)];
  const oneLine = first && !text.slice(box.open, first.start).includes('\n');
  const inner = first && !oneLine ? lineIndent(text, first.start) : `${outer}  `;
  const step = inner.startsWith(outer) && inner.length > outer.length ? inner.slice(outer.length) : '  ';
  const print = (v) => (oneLine ? JSON.stringify(v) : JSON.stringify(v, null, step).split('\n').join(eol + inner));
  const m = only(box.list, key);
  if (m) {
    if (JSON.stringify(JSON.parse(text.slice(m.value, m.end))) === JSON.stringify(value)) return text;
    return splice(text, [{ start: m.value, end: m.end, text: print(value) }]);
  }
  const body = `${JSON.stringify(key)}: ${print(value)}`;
  if (last) return splice(text, [{ start: last.end, end: last.end, text: oneLine ? `, ${body}` : `,${eol}${inner}${body}` }]);
  return splice(text, [{ start: box.open + 1, end: box.close, text: `${eol}${inner}${body}${eol}${outer}` }]);
}

const json = {
  read(text) {
    const { entry } = findJson(text);
    if (!entry) return null;
    const value = JSON.parse(text.slice(entry.value, entry.end));
    if (!value || typeof value !== 'object' || Array.isArray(value)) odd(`Its "${NAME}" entry is not an object.`);
    return value;
  },
  rest(text) {
    const root = parseJson(text) || {};
    if (root.mcpServers) { delete root.mcpServers[NAME]; if (!Object.keys(root.mcpServers).length) delete root.mcpServers; }
    return root;
  },
  raw(text) { const { entry } = findJson(text); return entry ? text.slice(entry.value, entry.end) : null; },
  write(text, want) {
    const { root, servers, entry } = findJson(text);
    if (!root) return `${JSON.stringify({ mcpServers: { [NAME]: want } }, null, 2)}\n`;
    if (!servers) return setMember(text, (x) => findJson(x).root, 'mcpServers', { [NAME]: want });
    if (!entry) return setMember(text, (x) => findJson(x).servers, NAME, want);
    // Each value is changed on its own, so other values keep their exact text (a large number would be rounded otherwise).
    const box = (x) => members(x, findJson(x).entry.value);
    const envOf = (x) => { const m = only(box(x).list, 'env'); return m && x[m.value] === '{' ? members(x, m.value) : null; };
    this.read(text); // Refuses an entry that is not an object.
    const { env, ...rest } = want;
    for (const [k, v] of Object.entries(rest)) text = setMember(text, box, k, v);
    if (!envOf(text)) return setMember(text, box, 'env', env);
    for (const [k, v] of Object.entries(env)) text = setMember(text, envOf, k, v);
    return text;
  },
  putRaw(text, raw) {
    const { entry } = findJson(text);
    if (!entry) odd('The entry is gone.');
    return splice(text, [{ start: entry.value, end: entry.end, text: raw }]);
  },
  remove(text) {
    const { servers, entry } = findJson(text);
    if (!entry) return text;
    const i = servers.list.indexOf(entry);
    if (servers.list.length === 1) return splice(text, [{ start: servers.open + 1, end: servers.close, text: '' }]);
    const [start, end] = i > 0 ? [servers.list[i - 1].end, entry.end] : [entry.start, servers.list[1].start];
    return splice(text, [{ start, end, text: '' }]);
  },
};

// ---------- TOML (Codex and Grok) ----------
const ESC = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
const DEC = '[+-]?(?:0|[1-9](?:_?\\d)*)';
const NUMBER = new RegExp(`^(?:true|false|[+-]?(?:inf|nan)|0x[\\da-fA-F](?:_?[\\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|${DEC}(?:\\.\\d(?:_?\\d)*)?(?:[eE][+-]?\\d(?:_?\\d)*)?)$`);
const TIME = /^(?:(\d{4})-(\d\d)-(\d\d))?(?:(^|[Tt ])(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?([Zz]|[+-](\d\d):(\d\d))?)?$/;
function isAtom(s) {
  if (NUMBER.test(s)) return true;
  const m = TIME.exec(s);
  if (!s || !m || (m[1] && m[5] && !m[4]) || (!m[1] && (m[4] || m[8]))) return false;
  const [y, mo, d, h, mi, sec, oh, om] = [m[1], m[2], m[3], m[5], m[6], m[7], m[9], m[10]].map((x) => Number(x ?? 0));
  if (m[1] && (mo < 1 || mo > 12 || d < 1 || d > (mo === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(mo) ? 30 : 31))) return false;
  return h < 24 && mi < 60 && sec <= 60 && oh < 24 && om < 60;
}
const badChar = (c) => c !== '\t' && (c < ' ' || c === '\x7f');

function parseToml(text) {
  let i = text.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const items = []; const tables = [];
  const lineNo = () => text.slice(0, i).split('\n').length;
  const fail = (what) => bad(`Line ${lineNo()} is not valid TOML (${what}).`);
  const matchAt = (re) => { re.lastIndex = i; return re.exec(text); };
  const blank = () => { while (text[i] === ' ' || text[i] === '\t') i += 1; };
  const comment = () => { if (text[i] === '#') while (i < text.length && text[i] !== '\n' && !text.startsWith('\r\n', i)) { if (badChar(text[i])) fail('a character that is not allowed'); i += 1; } };
  const gap = () => { for (;;) { const was = i; while (/[ \t\n]/.test(text[i] || '') || text.startsWith('\r\n', i)) i += 1; comment(); if (i === was) return; } };
  const lineEnd = () => {
    blank(); comment();
    if (i >= text.length) return;
    if (text[i] === '\r' && text[i + 1] === '\n') i += 1;
    if (text[i] !== '\n') fail('unexpected text');
    i += 1;
  };
  function string() {
    const q = text[i];
    const long = text.startsWith(q.repeat(3), i);
    let out = '';
    i += long ? 3 : 1;
    if (long && text[i] === '\r') i += 1;
    if (long && text[i] === '\n') i += 1;
    for (;;) {
      if (i >= text.length || (!long && text[i] === '\n')) fail('a text is not closed');
      if (long ? text.startsWith(q.repeat(3), i) : text[i] === q) {
        i += long ? 3 : 1;
        for (let n = 0; long && text[i] === q; n += 1) { if (n === 2) fail('too many quotes'); out += q; i += 1; }
        return out;
      }
      if (q === '"' && text[i] === '\\') {
        const c = text[i + 1];
        const hex = { x: 2, u: 4, U: 8 }[c];
        if (c in ESC) { out += ESC[c]; i += 2; }
        else if (hex) {
          const code = text.slice(i + 2, i + 2 + hex);
          if (code.length !== hex || !/^[\da-f]+$/i.test(code) || parseInt(code, 16) > 0x10FFFF || (parseInt(code, 16) >= 0xD800 && parseInt(code, 16) <= 0xDFFF)) fail('unknown escape');
          out += String.fromCodePoint(parseInt(code, 16)); i += 2 + hex;
        } else if (long && /\s/.test(c || '')) { i += 1; const from = i; while (/\s/.test(text[i] || '')) i += 1; if (!text.slice(from, i).includes('\n')) fail('unknown escape'); }
        else fail('unknown escape');
        continue;
      }
      if (badChar(text[i]) && !(long && (text[i] === '\n' || text.startsWith('\r\n', i)))) fail('a character that is not allowed');
      out += text[i]; i += 1;
    }
  }
  function key() {
    const parts = [];
    for (;;) {
      blank();
      if (text[i] === '"' || text[i] === "'") { if (text.startsWith(text[i].repeat(3), i)) fail('key'); parts.push(string()); } else {
        const m = matchAt(/[A-Za-z0-9_-]+/y);
        if (!m) fail('key');
        parts.push(m[0]); i += m[0].length;
      }
      blank();
      if (text[i] !== '.') return parts;
      i += 1;
    }
  }
  function value() {
    const c = text[i];
    if (c === '"' || c === "'") return string();
    if (c === '[') {
      const list = []; i += 1;
      for (;;) {
        gap();
        if (text[i] === ']') { i += 1; return list; }
        list.push(value()); gap();
        if (text[i] === ',') i += 1; else if (text[i] !== ']') fail('a list is not closed');
      }
    }
    if (c === '{') {
      const obj = Object.create(null); i += 1;
      for (;;) {
        gap();
        if (text[i] === '}') { i += 1; return obj; }
        const path = key(); if (text[i] !== '=') fail('= is missing');
        i += 1; blank();
        put(obj, path, value()); gap();
        if (text[i] === ',') i += 1; else if (text[i] !== '}') fail('a table is not closed');
      }
    }
    let m = matchAt(/[^\s,\]}#]+/y)?.[0] || '';
    const time = /^\d{4}-\d\d-\d\d$/.test(m) && /^ \d\d:[^\s,\]}#]+/.exec(text.slice(i + m.length, i + 100)); // A space may stand between date and time.
    if (time) m += time[0];
    if (!isAtom(m)) fail('value');
    i += m.length;
    return m === 'true' || m === 'false' ? m === 'true' : { atom: m };
  }
  const opened = new WeakSet(); // Tables made by a dotted key inside a one-line table. Only those can get more keys.
  function put(obj, path, v) {
    for (const p of path.slice(0, -1)) {
      if (!(p in obj)) { obj[p] = Object.create(null); opened.add(obj[p]); }
      obj = obj[p]; if (!obj || !opened.has(obj)) fail('a key is used twice');
    }
    if (path.at(-1) in obj) fail('a key is used twice');
    obj[path.at(-1)] = v;
  }
  // Which names exist, and how they were made. TOML does not allow a name to get another kind of value later.
  const node = (made, by = null) => ({ made, by, sub: new Map() }); // made: root | heading | parent | dotted | many | value
  const root = node('root');
  const under = (n) => (n.made === 'many' ? n.list.at(-1) : n);
  function openTable(path, many) {
    let at = root;
    for (const p of path.slice(0, -1)) {
      if (!at.sub.has(p)) at.sub.set(p, node('parent'));
      at = under(at.sub.get(p)); if (at.made === 'value') fail('a name is used for two things');
    }
    const name = path.at(-1); const old = at.sub.get(name);
    if (many) {
      if (old && old.made !== 'many') fail('a heading is used twice');
      const item = node('heading');
      if (old) old.list.push(item); else at.sub.set(name, { made: 'many', list: [item] });
      return item;
    }
    if (old && old.made !== 'parent') fail('a heading is used twice');
    if (old) { old.made = 'heading'; return old; }
    const made = node('heading'); at.sub.set(name, made); return made;
  }
  function addKey(home, path) {
    let at = home;
    for (const p of path.slice(0, -1)) {
      if (!at.sub.has(p)) at.sub.set(p, node('dotted', home));
      at = at.sub.get(p); if (at.made !== 'parent' && !(at.made === 'dotted' && at.by === home)) fail('a name is used for two things');
      Object.assign(at, { made: 'dotted', by: home }); // From now on it has no heading of its own.
    }
    if (at.sub.has(path.at(-1))) fail('a key is used twice');
    at.sub.set(path.at(-1), node('value'));
  }
  let table = { path: [], start: 0, body: i, node: root };
  for (;;) {
    gap();
    if (i >= text.length) break;
    const start = text.lastIndexOf('\n', i - 1) + 1;
    if (text[i] === '[') {
      const many = text[i + 1] === '['; i += many ? 2 : 1;
      const path = key();
      if (!text.startsWith(many ? ']]' : ']', i)) fail('a heading is not closed');
      i += many ? 2 : 1; lineEnd();
      table = { path, start, body: i, many, node: openTable(path, many) };
      tables.push(table);
      continue;
    }
    const path = key(); if (text[i] !== '=') fail('= is missing');
    i += 1; blank();
    const vStart = i; const v = value(); const vEnd = i;
    lineEnd();
    addKey(table.node, path);
    items.push({ path: [...table.path, ...path], value: v, start, end: i, vStart, vEnd, table });
  }
  return { items, tables };
}

const isOurs = (path) => path[0] === 'mcp_servers' && path[1] === NAME;
const str = (v) => JSON.stringify(v).replace(/\x7f/g, '\\u007f');
const lit = (v) => (Array.isArray(v) ? `[${v.map(lit).join(', ')}]` : str(String(v)));
const bareKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : str(k));
const plain = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : v);

// The part of the file from the heading of our entry to its last line. Only the usual way of writing it can be changed.
function tomlBlock({ items, tables }) {
  const ours = tables.filter((t) => isOurs(t.path));
  const mine = items.filter((it) => isOurs(it.path));
  if (!ours.length && !mine.length && !items.some((it) => it.path[0] === 'mcp_servers' && it.path.length === 1)) return null;
  const inline = items.find((it) => it.path[0] === 'mcp_servers' && it.path.length === 1);
  if (inline) { if (inline.value && NAME in inline.value) odd('Its agent-hub entry is written in an unusual way.'); odd('Its MCP servers are written on one line.'); }
  const from = tables.indexOf(ours[0]);
  if (!ours.length || ours[0].path.length !== 2 || mine.some((it) => !ours.includes(it.table)) || ours.some((t, n) => t.many || tables[from + n] !== t)) odd('Its agent-hub entry is written in an unusual way.');
  return { start: ours[0].start, end: Math.max(ours.at(-1).body, ...mine.map((it) => it.end)), head: ours[0], ours, mine };
}

const toml = {
  read(text) {
    const doc = parseToml(text);
    const block = tomlBlock(doc);
    if (!block) return null;
    const out = {};
    for (const it of block.mine) {
      let at = out;
      for (const p of it.path.slice(2, -1)) at = at[p] ??= {};
      at[it.path.at(-1)] = plain(it.value);
    }
    return out;
  },
  rest(text) {
    const { items, tables } = parseToml(text);
    const others = tables.filter((t) => !isOurs(t.path));
    return [others.map((t) => [t.path, Boolean(t.many)]), items.filter((it) => !isOurs(it.path)).map((it) => [others.indexOf(it.table), it.path, plain(it.value)])];
  },
  raw(text) { const b = tomlBlock(parseToml(text)); return b ? text.slice(b.start, b.end) : null; },
  write(text, want) {
    const eol = eolOf(text);
    const block = tomlBlock(parseToml(text));
    const envLines = (env) => Object.entries(env).map(([k, v]) => `${bareKey(k)} = ${lit(v)}`);
    if (!block) {
      const lines = [`[mcp_servers.${NAME}]`, `command = ${lit(want.command)}`, `args = ${lit(want.args)}`, `[mcp_servers.${NAME}.env]`, ...envLines(want.env), ''];
      const lead = !text.trim() ? '' : text.endsWith('\n') ? eol : eol + eol;
      return text + lead + lines.join(eol);
    }
    const edits = []; const top = []; let tail = '';
    const atEnd = (pos, s) => (s && !text.slice(0, pos).endsWith('\n') ? eol + s : s); // The last line may have no line break.
    const find = (...path) => block.mine.find((it) => it.path.length === path.length + 2 && path.every((p, n) => it.path[n + 2] === p));
    const set = (it, v) => edits.push({ start: it.vStart, end: it.vEnd, text: lit(v) });
    for (const k of ['command', 'args']) { const it = find(k); if (it) set(it, want[k]); else top.push(`${k} = ${lit(want[k])}`); }
    const envTable = block.ours.find((t) => t.path.length === 3 && t.path[2] === 'env');
    const inline = find('env');
    if (inline) {
      const env = { ...plain(inline.value), ...want.env };
      if (Object.values(env).some((v) => typeof v !== 'string')) odd('Its agent-hub entry is written in an unusual way.');
      edits.push({ start: inline.vStart, end: inline.vEnd, text: `{ ${envLines(env).join(', ')} }` });
    } else {
      const missing = {};
      for (const [k, v] of Object.entries(want.env)) { const it = find('env', k); if (it) set(it, v); else missing[k] = v; }
      const dotted = !envTable && block.mine.some((it) => it.path[2] === 'env');
      if (Object.keys(missing).length) {
        if (envTable) edits.push({ start: envTable.body, end: envTable.body, text: atEnd(envTable.body, envLines(missing).map((l) => l + eol).join('')) });
        else if (dotted) top.push(...envLines(missing).map((l) => `env.${l}`));
        else tail = [`[mcp_servers.${NAME}.env]`, ...envLines(missing), ''].join(eol);
      }
    }
    if (top.length && tail && block.head.body === block.end) { top.push(tail.replace(/\r?\n$/, '')); tail = ''; } // Both go to the same place, in this order.
    if (top.length) edits.push({ start: block.head.body, end: block.head.body, text: atEnd(block.head.body, top.map((l) => l + eol).join('')) });
    if (tail) edits.push({ start: block.end, end: block.end, text: atEnd(block.end, tail) });
    return splice(text, edits);
  },
  putRaw(text, raw) {
    const b = tomlBlock(parseToml(text));
    if (!b) odd('The entry is gone.');
    const lineBreak = b.end < text.length && !raw.endsWith('\n') ? eolOf(text) : ''; // It was the last line then, and is not any more.
    return splice(text, [{ start: b.start, end: b.end, text: raw + lineBreak }]);
  },
  remove(text) {
    const b = tomlBlock(parseToml(text));
    if (!b) return text;
    const before = text.slice(0, b.start).replace(/(\r?\n)\r?\n$/, '$1');
    return before + text.slice(b.end);
  },
};

const KINDS = { json, toml };
export const readEntry = (kind, text) => KINDS[kind].read(text);
export const rawEntry = (kind, text) => KINDS[kind].raw(text);

// The entry as it was written, so a change that has no other meaning for a program (a comment, a rounded number) is noticed too.
// Apps that write their JSON file again may space it differently, so spaces between values do not count there.
export function entryText(kind, text) {
  const raw = rawEntry(kind, text);
  if (raw === null) return null;
  return kind === 'json' ? raw.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (m) => (m[0] === '"' ? m : '')) : raw.replace(/\r\n/g, '\n').trimEnd();
}

// Changes the entry and then checks that nothing else in the file has another meaning now.
function checked(kind, text, next, expected) {
  const k = KINDS[kind];
  if (JSON.stringify(k.rest(text)) !== JSON.stringify(k.rest(next)) || !expected(k.read(next))) odd('It could not be changed safely.');
  return next;
}
export const writeEntry = (kind, text, want) => checked(kind, text, KINDS[kind].write(text, want), (e) => e && e.command === want.command && JSON.stringify(e.args) === JSON.stringify(want.args) && Object.entries(want.env).every(([k, v]) => e.env?.[k] === v));
export const restoreEntry = (kind, text, raw) => (raw === null ? checked(kind, text, KINDS[kind].remove(text), (e) => e === null) : checked(kind, text, KINDS[kind].putRaw(text, raw), (e) => e !== null));
