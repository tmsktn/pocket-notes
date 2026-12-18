// Pure text logic: no DOM, no file access. Covered by test/markdown.test.js.

const pad = n => String(n).padStart(2, '0');
export const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parseYmd = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
export const addDays = (s, n) => { const d = parseYmd(s); d.setDate(d.getDate() + n); return ymd(d); };
const daysBetween = (a, b) => Math.round((parseYmd(b) - parseYmd(a)) / 864e5);

const TASK = /^(\s*(?:>\s*)*(?:[-*+]|\d+[.)])\s+)\[(.)\](\s+)(.*)$/;
const DATE = String.raw`\s*(\d{4}-\d{2}-\d{2})`;
const FIELDS = {
  due: new RegExp(`(?:📅|📆|🗓)\\uFE0F?${DATE}`, 'u'),
  scheduled: new RegExp(`(?:⏳|⌛)\\uFE0F?${DATE}`, 'u'),
  start: new RegExp(`🛫\\uFE0F?${DATE}`, 'u'),
  done: new RegExp(`✅\\uFE0F?${DATE}`, 'u'),
  created: new RegExp(`➕\\uFE0F?${DATE}`, 'u'),
  cancelled: new RegExp(`❌\\uFE0F?${DATE}`, 'u'),
};
const RECUR = /🔁\uFE0F?\s*([a-zA-Z0-9, ]+)/u;
const PRIORITY = [['🔺', 0], ['⏫', 1], ['🔼', 2], ['🔽', 4], ['⏬', 5]];
const BLOCK_ID = /\s+\^[\w-]+\s*$/;

export function parseTask(line) {
  const m = TASK.exec(line.replace(/\r$/, ''));
  if (!m) return null;
  const t = { status: m[2], isDone: /[xX]/.test(m[2]), isCancelled: m[2] === '-', priority: 3 };
  let text = m[4].replace(BLOCK_ID, '');
  for (const [k, re] of Object.entries(FIELDS)) {
    const f = re.exec(text);
    if (f) { t[k] = f[1]; text = text.replace(re, ''); }
  }
  const r = RECUR.exec(text);
  if (r) { t.recur = r[1].trim(); text = text.replace(RECUR, ''); }
  for (const [e, p] of PRIORITY) if (text.includes(e)) { t.priority = p; text = text.replace(e, ''); }
  t.text = text.replace(/\uFE0F/g, '').replace(/\s+/g, ' ').trim();
  return t;
}

const appendField = (line, s) => {
  const id = BLOCK_ID.exec(line);
  const body = id ? line.slice(0, id.index) : line;
  return `${body.trimEnd()} ${s}${id ? id[0] : ''}`;
};
const removeField = (line, re) => line.replace(new RegExp(`\\s*${re.source}`, 'u'), '');

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Next date for a repeat rule, or null when the rule isn't one we understand. */
export function nextDate(rule, from) {
  const r = rule.toLowerCase().trim();
  if (r === 'every weekday') {
    let d = addDays(from, 1);
    while ([0, 6].includes(parseYmd(d).getDay())) d = addDays(d, 1);
    return d;
  }
  const wd = /^every (\w+day)$/.exec(r);
  if (wd && WEEKDAYS.includes(wd[1])) {
    const diff = (WEEKDAYS.indexOf(wd[1]) - parseYmd(from).getDay() + 7) % 7;
    return addDays(from, diff || 7);
  }
  const m = /^every (?:(\d+) )?(day|week|month|year)s?$/.exec(r);
  if (!m || m[1] === '0') return null;
  const n = Number(m[1] || 1);
  if (m[2] === 'day') return addDays(from, n);
  if (m[2] === 'week') return addDays(from, 7 * n);
  const d = parseYmd(from), day = d.getDate();
  d.setDate(1);
  d.setMonth(d.getMonth() + n * (m[2] === 'year' ? 12 : 1));
  d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
  return ymd(d);
}

/**
 * Toggle a task line. Returns { lines, unsupportedRecur }: a completed repeating
 * task yields two lines, the next occurrence first (as Obsidian Tasks does).
 */
export function toggleTask(raw, today) {
  const cr = raw.endsWith('\r') ? '\r' : '';
  const line = cr ? raw.slice(0, -1) : raw;
  const t = parseTask(line);
  if (!t) return null;
  const setStatus = (l, c) => l.replace(TASK, (_, a, _s, b, rest) => `${a}[${c}]${b}${rest}`);
  if (t.isDone || t.isCancelled) {
    const l = removeField(removeField(setStatus(line, ' '), FIELDS.done), FIELDS.cancelled);
    return { lines: [l + cr] };
  }
  const done = appendField(setStatus(line, 'x'), `✅ ${today}`);
  if (!t.recur) return { lines: [done + cr] };

  const whenDone = / when done$/i.test(t.recur);
  const anchor = t.due || t.scheduled || t.start;
  const next = nextDate(t.recur.replace(/ when done$/i, ''), whenDone || !anchor ? today : anchor);
  if (!next) return { lines: [done + cr], unsupportedRecur: t.recur };
  let copy = line.replace(BLOCK_ID, '');
  if (anchor) {
    const shift = daysBetween(anchor, next);
    for (const k of ['due', 'scheduled', 'start'])
      if (t[k]) copy = copy.replace(FIELDS[k], s => s.replace(t[k], addDays(t[k], shift)));
  } else copy = appendField(copy, `📅 ${next}`);
  return { lines: [copy + cr, done + cr] };
}

export function setDue(raw, date) {
  const cr = raw.endsWith('\r') ? '\r' : '';
  const line = cr ? raw.slice(0, -1) : raw;
  if (!parseTask(line)) return raw;
  if (!date) return removeField(line, FIELDS.due) + cr;
  if (FIELDS.due.test(line)) return line.replace(FIELDS.due, (s, d) => s.replace(d, date)) + cr;
  return appendField(line, `📅 ${date}`) + cr;
}

export function frontmatterEnd(text) {
  const m = /^---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?=\r?\n|$)/.exec(text);
  return m ? m[0].length : 0;
}

const stripCode = s => s.replace(/(`+)(?!`).*?[^`]\1(?!`)/g, m => ' '.repeat(m.length));
export const WIKILINK = /(!?)\[\[([^\[\]\n|#\\]*)(#[^\[\]\n|\\]*)?(?:\\?\|([^\[\]\n]*))?\]\]/g;
const MDLINK = /(!?)\[[^\]\n]*\]\(<?([^)>\n]+?)>?(?:\s+"[^"]*")?\)/g;
// A tag is # then letters, digits, _ - or /, with at least one non-digit, after a space or line start.
export const TAG_BODY = String.raw`[\p{L}\p{N}_/-]*[\p{L}_/-][\p{L}\p{N}_/-]*`;
export const TAG_AT = new RegExp(`^#(${TAG_BODY})`, 'u');
const TAG = new RegExp(`(?:^|\\s)#(${TAG_BODY})`, 'gu');
/** Inline tags in a line of text, outside code. */
export const tagsIn = line => [...stripCode(line).matchAll(TAG)].map(m => m[1]);
/** Whether a search for #query finds this tag: the same tag, or one nested under it. Ignores case. */
export const isTagQuery = q => new RegExp(`^#${TAG_BODY}$`, 'u').test(q.trim());
export function tagMatches(tag, query) {
  const t = tag.toLowerCase().replace(/\/+$/, ''), q = query.trim().toLowerCase().replace(/^#/, '').replace(/\/+$/, '');
  return !!q && (t === q || t.startsWith(`${q}/`));
}

/** Tasks, links, tags and headings of one note. */
export function analyze(text) {
  const out = { tasks: [], links: [], tags: new Set(), headings: [] };
  const fm = frontmatterEnd(text);
  if (fm) {
    const y = /^tags:[ \t]*(.*(?:\r?\n[ \t]*- .*)*)/m.exec(text.slice(0, fm));
    if (y) for (const t of y[1].split(/[\[\],\n]|^\s*- /m)) {
      const c = t.replace(/^\s*-\s+/, '').replace(/["'#\r]/g, '').trim();
      if (c) out.tags.add(c);
    }
  }
  let fence = null, offset = 0, n = 0;
  for (const full of text.split('\n')) {
    const at = offset, num = n++;
    offset += full.length + 1;
    if (at < fm) continue;
    const raw = full.replace(/\r$/, '');
    const f = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !f[2].trim()) fence = null;
      continue;
    }
    if (f) { fence = f[1]; continue; }
    const t = parseTask(raw);
    if (t) out.tasks.push({ ...t, line: num, raw: full });
    const h = /^(#{1,6})\s+(.*?)\s*#*$/.exec(raw);
    if (h) out.headings.push({ level: h[1].length, text: h[2], line: num });
    const s = stripCode(raw);
    for (const m of s.matchAll(WIKILINK)) if (m[2].trim()) out.links.push({ target: m[2].trim(), line: num });
    for (const m of s.matchAll(MDLINK)) if (!/^[a-z][a-z0-9+.-]*:/i.test(m[2])) {
      let p = m[2].split('#')[0];
      try { p = decodeURIComponent(p); } catch { /* keep as written */ }
      if (p) out.links.push({ target: p, line: num, rel: true });
    }
    for (const t of tagsIn(raw)) out.tags.add(t);
  }
  return out;
}

/** Point [[old]] links at a new name, leaving code and everything else alone. */
export function retargetLinks(text, isOld, newName) {
  let fence = null;
  return text.split('\n').map(line => {
    const f = /^\s*(?:>\s*)*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null; return line; }
    if (f) { fence = f[1]; return line; }
    const masked = stripCode(line);
    let out = '', last = 0;
    for (const m of masked.matchAll(WIKILINK)) {
      if (!isOld(m[2].trim())) continue;
      const s = m.index + m[1].length + 2;
      out += line.slice(last, s) + newName;
      last = s + m[2].length;
    }
    return out + line.slice(last);
  }).join('\n');
}

// --- tables ---------------------------------------------------------------
export function splitRow(line) {
  const cells = [''];
  const s = line.trim().replace(/^\|/, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { cells[cells.length - 1] += '|'; i++; }
    else if (s[i] === '|') cells.push('');
    else cells[cells.length - 1] += s[i];
  }
  if (cells.length > 1 && !cells.at(-1).trim()) cells.pop();
  return cells.map(c => c.trim());
}
export function parseTable(src) {
  const lines = src.split('\n').filter(l => l.trim());
  const head = splitRow(lines[0]);
  const align = splitRow(lines[1] || '').map(c => (c.startsWith(':') ? 'l' : '') + (c.endsWith(':') ? 'r' : ''));
  const rows = [head, ...lines.slice(2).map(splitRow)];
  const width = Math.max(...rows.map(r => r.length)); // never drop surplus cells
  for (const r of rows) while (r.length < width) r.push('');
  while (align.length < width) align.push('');
  return { rows, align };
}
export function formatTable({ rows, align }) {
  const esc = rows.map(r => r.map(c => c.replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')));
  const w = align.map((_, i) => Math.max(3, ...esc.map(r => r[i].length)));
  const fmt = r => `| ${r.map((c, i) => c.padEnd(w[i])).join(' | ')} |`;
  const sep = align.map((a, i) => {
    const l = a.includes('l') ? ':' : '', r = a.includes('r') ? ':' : '';
    return l + '-'.repeat(w[i] - l.length - r.length) + r;
  });
  return [fmt(esc[0]), fmt(sep), ...esc.slice(1).map(fmt)].join('\n');
}

// --- names and templates ----------------------------------------------------
/** Why a note path can't be used on Windows, or null if it's fine. */
export function badPath(path) {
  for (const p of path.split('/')) {
    if (!p.trim()) return 'Names can’t be empty.';
    if (/[\\:*?"<>|\u0000-\u001f]/.test(p)) return 'Names can’t contain \\ : * ? " < > |';
    if (/[. ]$/.test(p) || p.startsWith(' ')) return 'Names can’t start with a space, or end with a space or dot.';
    if (p.startsWith('.')) return 'Names can’t start with a dot.';
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)) return `“${p}” is a reserved name on Windows.`;
  }
  return null;
}

export function fillTemplate(text, title, now = new Date()) {
  const p = {
    date: ymd(now), time: `${pad(now.getHours())}:${pad(now.getMinutes())}`, title,
    FOAM_TITLE: title, FOAM_DATE_YEAR: String(now.getFullYear()), FOAM_DATE_MONTH: pad(now.getMonth() + 1),
    FOAM_DATE_DATE: pad(now.getDate()), FOAM_DATE_HOUR: pad(now.getHours()), FOAM_DATE_MINUTE: pad(now.getMinutes()),
  };
  return text.replace(/\{\{(date|time|title)\}\}/g, (_, k) => p[k])
    .replace(/\$\{?(FOAM_[A-Z_]+)\}?/g, (m, k) => p[k] ?? m);
}
