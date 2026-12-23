// Hides obvious secrets before text is saved or synced. A safety net on purpose, not a parser: it knows
// (1) the formats of well-known keys, (2) fields named like a secret, and (3) "label: value" on one line.
// When unsure, it leaves the text alone. If a new case needs more than one line here, leave it out.
export const HIDDEN = '[REDACTED_SECRET]';
const LABEL = 'Password or key';

const KEY_FORMATS = [
  ['Google API key', /\bAIza[\w-]{30,45}/g],
  ['GitHub token', /\b(?:gh[pousr]_|github_pat_)\w{20,255}/g],
  ['OpenAI/Anthropic key', /\bsk-[\w-]{20,300}/g],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['Payment key', /\b[srp]k_(?:live|test)_[0-9A-Za-z]{16,255}/g],
  ['Service token', /\b(?:(?:npm_|hf_)[0-9A-Za-z]{30,255}|(?:glpat-|xox[abprs]-)[\w-]{20,255})/g],
  ['Web token', /\beyJ[\w-]{10,2000}\.[\w-]{10,4000}\.[\w-]{10,1000}/g],
  ['Private key block', /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----)[^]){0,20000}-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:(?:\\[rn]|\s){1,4}[\w+/=]{40,20000}){1,500})/g],
  ['Webhook address', /(https:\/\/(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services)\/)[\w/-]{4,300}/gi],
  ['Password in address', /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"']{0,100}:)([^\s@/"']{1,200})(?=@[\w.-])/gi],
  ['Login header', /(\b(?:Bearer|Basic|Authorization\\{0,3}["']?[:=] ?\\{0,3}["']?Token) )([\w.~+/=-]{8,4000})/gi],
];

const PASSWORD = 'pass(?:word|wd|phrase|code)|pwd|パスワード|暗証番号|密码|密碼';
const NAME = `(?:${PASSWORD}|secret|token|(?:api|access|secret|private|auth|signing|encryption|account)[ _-]?key)`;
const SHORT = '(?:(?:db|smtp|mail|user|admin|root)_)?(?:pass|pw)'; // Too common as a word, so only as the whole name.
const SECRET_NAME = new RegExp(`(?:${NAME}(?:[_-]?(?:\\d{1,3}|base|value|confirm|old|new))?|(?:password|secret|api[_-]?key)s|^${SHORT})$`, 'i');
const NOT_SECRET = /^(?:pwd|oldpwd|accesskey)$|^--no-|(?:max|min|num|eos|bos|pad|unk|next|cur|current|special)[_-]?token$/i;
const isSecretName = (name) => SECRET_NAME.test(name.replace(/[^\p{L}\p{N}]+$/u, '')) && !NOT_SECRET.test(name);

const STAND_IN = /^(?:\$?\{.*\}\}?|\$?\(.*|<[^<>]*>?|\[[^\]]*\]|\$(?:env:)?[A-Za-z_]+(?:(?:->|\.|\[).*)?|%\w+%|%[sd]|\*+|x{3,}|\.{2,}|…|_+|your[ _-].*|none|null|nil|true|false|undefined|n\/a|password|secret|token|string)$/i;
const CODE = /[()[\]{}]|=>|^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$|^(?:task|proj|msg|run|mem|log|handoff)_[0-9a-f]{8,}$|^[&#]|-(?:based|hashed|encoded|character|bit)$/i; // user.password, task_12ab34cd56ef, SHA256-hashed
// Letters with digits, a long number, or a symbol inside: made up, not an ordinary word.
const madeUp = (v) => v.length >= 4 && !CODE.test(v) && (/\d{4}/.test(v) || (/\d/.test(v) && /[A-Za-z]/.test(v)) || /[!@#$%^&*+=?~]/.test(v));
const WORD = /^(?:required|optional|missing|invalid|incorrect|wrong|empty|unset|hidden|expired|hash|hashed|number|boolean|text|varchar|user\w*|input|value|here|same|changed?|reset|yes|no)$/i;

// Before the value: DB_PASSWORD= | "password": " | **Password:** | --password | the password is | <password> | | password | | setItem('token', '
const VALUE = '(?:(\\\\{0,7}["\'`])(?![\\s,;:)])((?:(?!\\3)[^\\r\\n]){1,500})\\3|((?:(?!\\\\+[nrt"\']|[&;][\\w ]{1,40}=)[^\\s"`<|,]){1,500}))';
const LABELLED = new RegExp(
  `(?<![\\w-])((?:--?)?[\\w.-]{0,40}(?:${NAME}[\\w-]{0,8}|(?<![A-Za-z]|[A-Za-z]_)${SHORT})\\\\{0,7}["'\`]?\\]?[*_]{0,2}(?: \\([^()\\r\\n]{1,30}\\))?)` +
  '(\\s{0,2}(?::=|=>|[:：]|=(?!=))[*_]{0,2}[ \\t]{0,4}| (?:is|was):? |は|是|(?<=["\']),? ?["\']?value["\']?[:=] ?|(?<=["\']), ?| ?\\| ?|(?: id="\\w{1,20}")?>|,? ?(?:\\r?\\n *)?value: | )' + VALUE, 'gi');
// Commands that take a password without saying so.
const COMMAND = /(\b(?:(?:curl|http)\b[^\r\n]{0,200}? (?:-u|--user|--auth) ["']?[\w.@-]{1,60}:["']?|mysql(?:dump)?\b[^\r\n]{0,200}? -p["']?(?!\d+:)|sshpass -p ["']?|docker login\b[^\r\n]{0,200}? -p |redis-cli\b[^\r\n]{0,200}? -a ))([^\s"'<$:]{4,200})/g;
const COOKIE = /(\bCookie["']?: ?["']?)([^\r\n"'|]{1,4000})/gi;

function hideLabelled(text, hit) {
  return text.replace(LABELLED, (all, label, joiner, quote, quoted, bare, at) => {
    const name = label.replace(/ \(.*$/, '').replace(/\\*["'`]?\]?[*_]*$/, '');
    if (!isSecretName(name)) return all;
    const value = quote ? quoted : bare.replace(/[.;:)}\]'\\]+$/, '');
    if (!value || value.includes(HIDDEN) || STAND_IN.test(value.trim()) || /\s$/.test(value)) return all;
    const sign = joiner.trim();
    const assigns = /^(?::=|=>|[:=：])/.test(sign);
    const rest = text.slice(at + all.length, at + all.length + 3);
    const plainWord = /^[A-Za-z]{6,}$/.test(value) && !WORD.test(value) && new RegExp(PASSWORD, 'i').test(name) && /^(?:$|[\r\n]|, | \|)/.test(rest);
    const setting = /^[A-Z][A-Z0-9_]*$/.test(name) && sign === '=' && !/^=\s/.test(joiner) && !CODE.test(value); // "API_KEY= no value" is an empty setting
    const sure = quote ? assigns && !(/\s/.test(value) && /^--/.test(name)) : assigns && (plainWord || setting);
    if (!sure && !(madeUp(value) && (sign || /^-/.test(name) || /^[A-Z_]+$/.test(name)))) return all;
    hit();
    return label + joiner + (quote ? quote + HIDDEN + quote : HIDDEN + bare.slice(value.length));
  });
}

// Every rule stays on one line (except a private key block) and has a fixed maximum length, so time grows evenly with the text.
export function sanitizeText(value, { keepLines = false } = {}) {
  if (typeof value !== 'string' || !value) return { text: value ?? '', redacted: [] };
  const found = new Set();
  let text = value;
  for (const [name, re] of KEY_FORMATS) {
    text = text.replace(re, (all, prefix) => {
      const keep = typeof prefix === 'string' ? prefix : '';
      if (all.includes(HIDDEN) || STAND_IN.test(all.slice(keep.length)) || (name === 'Login header' && !/\d/.test(all.slice(keep.length)))) return all;
      found.add(name);
      return keep + HIDDEN + (keepLines ? '\n'.repeat(all.split('\n').length - 1) : '');
    });
  }
  for (const re of [COMMAND, COOKIE]) text = text.replace(re, (all, before, v) => (v.includes(HIDDEN) || STAND_IN.test(v) || (re === COOKIE && !/=.*\d/.test(v)) ? all : (found.add(LABEL), before + HIDDEN)));
  text = hideLabelled(text, () => found.add(LABEL));
  return { text, redacted: [...found] };
}

const ID_FIELD = /^(?:id|version|slug|.*_id|.*_at|.*_slug|.*_commit)$/;

// Cleans every piece of text in a value. A field named like a secret is hidden whatever it holds.
export function sanitizeDeep(value, found = new Set(), secret = false) {
  if (typeof value === 'string' || (secret && typeof value === 'number')) {
    if (secret && !STAND_IN.test(String(value).trim()) && value !== '') { found.add(LABEL); return HIDDEN; }
    const { text, redacted } = sanitizeText(value);
    redacted.forEach((r) => found.add(r));
    return text;
  }
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, found, secret));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ID_FIELD.test(k) ? v : sanitizeDeep(v, found, secret || isSecretName(k))]));
  }
  return value;
}

export function sanitizeFields(obj) {
  const found = new Set();
  return { clean: sanitizeDeep({ ...obj }, found), redacted: [...found] };
}

// Cleans a database row on its way out to the sync repo, so text saved before a rule existed is covered as well.
export function sanitizeRow(row) {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => {
    if (typeof v !== 'string' || ID_FIELD.test(k)) return [k, v];
    if (k.endsWith('_json')) {
      try { return [k, JSON.stringify(sanitizeDeep(JSON.parse(v)))]; } catch {}
    }
    return [k, sanitizeText(v).text];
  }));
}
