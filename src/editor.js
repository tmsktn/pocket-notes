import { EditorState, StateField, StateEffect, EditorSelection } from '@codemirror/state';
import { EditorView, ViewPlugin, Decoration, WidgetType, keymap, drawSelection, dropCursor, placeholder } from '@codemirror/view';
import { history, historyKeymap, defaultKeymap, indentWithTab } from '@codemirror/commands';
import { syntaxTree, syntaxHighlighting, HighlightStyle } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { search, searchKeymap } from '@codemirror/search';
import { tags as t } from '@lezer/highlight';
import { TAG_AT, TAG_BODY, WIKILINK, frontmatterEnd, parseTable, formatTable, parseTask, toggleTask, setDue, ymd, addDays } from './markdown.js';

export const el = (tag, props = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (k === 'class') n.className = v;
    else if (k === 'value' || k === 'checked') n[k] = v;
    else n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.flat().filter(k => k != null && k !== false));
  return n;
};

// --- [[wikilinks]] and ==highlights== as Markdown syntax ---------------------
const extraSyntax = {
  defineNodes: ['WikiLink', 'Highlight', 'HighlightMark', 'Tag'],
  parseInline: [{
    name: 'WikiLink', before: 'Link',
    parse(cx, next, pos) {
      if (next !== 91 && next !== 33) return -1;
      const m = new RegExp(`^${WIKILINK.source}`).exec(cx.slice(pos, cx.end));
      return m && m[0].length > 4 ? cx.addElement(cx.elt('WikiLink', pos, pos + m[0].length)) : -1;
    },
  }, {
    name: 'Tag', before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 35) return -1;
      if (pos > cx.offset && !/\s/.test(String.fromCharCode(cx.char(pos - 1)))) return -1;
      const m = TAG_AT.exec(cx.slice(pos, cx.end));
      return m ? cx.addElement(cx.elt('Tag', pos, pos + m[0].length)) : -1;
    },
  }, {
    name: 'Highlight', before: 'Emphasis',
    parse(cx, next, pos) {
      if (next !== 61) return -1;
      const m = /^==(?=\S)([^=\n]+)==/.exec(cx.slice(pos, cx.end));
      if (!m) return -1;
      const end = pos + m[0].length;
      return cx.addElement(cx.elt('Highlight', pos, end, [
        cx.elt('HighlightMark', pos, pos + 2), ...cx.parser.parseInline(m[1], pos + 2), cx.elt('HighlightMark', end - 2, end)]));
    },
  }],
};

// --- rendering inline Markdown outside the editor (table cells, task list) ---
const INLINE = new RegExp(String.raw`(\x60+)(.+?)\1|(!?)\[\[([^\[\]|]+?)(?:\|([^\[\]]*))?\]\]|(!?)\[([^\]]*)\]\(([^)\s]+)[^)]*\)|\*\*(.+?)\*\*|~~(.+?)~~|==(.+?)==|\*([^*\s][^*]*?)\*|(?<!\w)_([^_]+)_(?!\w)|(https?:\/\/[^\s<>)]+)|(?<!\S)#(${TAG_BODY})`, 'gu');
export function renderInline(text, onLink) {
  const out = [];
  let last = 0;
  const link = (label, target, kind) => el('a', { class: `link ${kind}`, title: target, onclick: e => { e.preventDefault(); e.stopPropagation(); onLink(target, kind); } }, label);
  for (const m of text.matchAll(INLINE)) {
    out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[2]) out.push(el('code', {}, m[2]));
    else if (m[4]) out.push(link(m[5] || m[4], m[4], 'wiki'));
    else if (m[8]) out.push(link(m[7] || m[8], m[8], 'md'));
    else if (m[9]) out.push(el('strong', {}, renderInline(m[9], onLink)));
    else if (m[10]) out.push(el('s', {}, renderInline(m[10], onLink)));
    else if (m[11]) out.push(el('mark', {}, renderInline(m[11], onLink)));
    else if (m[12] || m[13]) out.push(el('em', {}, renderInline(m[12] || m[13], onLink)));
    else if (m[14]) out.push(link(m[14], m[14], 'md'));
    else out.push(el('a', { class: 'tag', title: `Show #${m[15]}`, onclick: e => { e.preventDefault(); e.stopPropagation(); onLink(m[15], 'tag'); } }, `#${m[15]}`));
  }
  out.push(text.slice(last));
  return out.filter(x => x !== '');
}

// --- widgets -----------------------------------------------------------------
class Bullet extends WidgetType {
  eq() { return true; }
  toDOM() { return el('span', { class: 'md-bullet' }, '•'); }
  ignoreEvent() { return false; }
}
class Rule extends WidgetType {
  eq() { return true; }
  toDOM() { return el('span', { class: 'md-hr' }); }
  ignoreEvent() { return false; }
}
class Checkbox extends WidgetType {
  constructor(status, hooks) { super(); this.status = status; this.hooks = hooks; }
  eq(o) { return o.status === this.status; }
  toDOM(view) {
    const box = el('input', { type: 'checkbox', class: 'md-check', checked: /[xX]/.test(this.status), 'aria-label': 'Task done' });
    if (!/[ xX]/.test(this.status)) box.indeterminate = true;
    box.addEventListener('mousedown', e => e.preventDefault());
    box.addEventListener('click', e => { e.preventDefault(); toggleTaskAt(view, view.posAtDOM(box), this.hooks); });
    return box;
  }
  ignoreEvent() { return true; }
}
class Picture extends WidgetType {
  constructor(src, alt, hooks) { super(); Object.assign(this, { src, alt, hooks }); }
  eq(o) { return o.src === this.src && o.alt === this.alt; }
  toDOM(view) {
    const box = el('span', { class: 'md-image' });
    if (/^[a-z][a-z0-9+.-]*:/i.test(this.src)) {
      box.append(el('span', { class: 'md-noimage' }, `Web image not loaded: ${this.alt || this.src}`));
      return box;
    }
    const w = /^\d+$/.test(this.alt) ? Number(this.alt) : null;
    this.hooks.imageUrl(this.src).then(url => {
      if (!url) return box.replaceChildren(el('span', { class: 'md-noimage' }, `Image not found: ${this.src}`));
      const img = el('img', { src: url, alt: this.alt, width: w });
      img.onload = () => view.requestMeasure();
      box.replaceChildren(img);
    });
    return box;
  }
  ignoreEvent() { return false; }
}

const showSource = StateEffect.define();
class Table extends WidgetType {
  constructor(src, hooks) { super(); this.src = src; this.hooks = hooks; }
  eq(o) { return o.src === this.src; }
  ignoreEvent() { return true; }
  toDOM(view) {
    const data = parseTable(this.src);
    const { rows, align } = data;
    const wrap = el('div', { class: 'md-table' });
    const commit = focus => {
      const next = formatTable(data);
      const from = view.posAtDOM(wrap);
      // The document may already have moved on; only replace what we rendered.
      if (view.state.sliceDoc(from, from + this.src.length) !== this.src) return;
      if (next !== this.src && JSON.stringify(parseTable(this.src)) !== JSON.stringify(data))
        view.dispatch({ changes: { from, to: from + this.src.length, insert: next }, userEvent: 'input.table' });
      if (focus) requestAnimationFrame(() => {
        for (const w of view.dom.querySelectorAll('.md-table')) if (view.posAtDOM(w) === from)
          w.querySelector(`[data-cell="${focus.join('-')}"]`)?.focus();
      });
    };
    const addRow = at => { rows.splice(at, 0, rows[0].map(() => '')); commit([at, 0]); };
    // A cell becomes a real text field while edited. Nested contenteditable would share the
    // note's selection, so Ctrl+A in a cell would select (and typing replace) the whole note.
    const cell = (r, c) => {
      const show = () => td.replaceChildren(...renderInline(rows[r][c], this.hooks.onLink));
      const edit = () => {
        if (td.querySelector('textarea')) return;
        const box = el('textarea', { rows: 1, spellcheck: 'false', 'aria-label': `Row ${r + 1}, column ${c + 1}`, value: rows[r][c] });
        let finished = false;
        const finish = (keep = true) => {
          if (finished) return false;
          finished = true;
          const v = box.value.replace(/\s+/g, ' ').trim(), dirty = keep && v !== rows[r][c];
          if (keep) rows[r][c] = v;
          show();
          return dirty;
        };
        const go = (nr, nc) => { finish(); if (nr >= rows.length) addRow(rows.length); else commit([nr, nc]); };
        wrap.settle = finish;
        box.addEventListener('blur', () => { if (finish()) commit(); });
        box.addEventListener('keydown', e => {
          if (e.isComposing) return;
          if (e.key === 'Tab') {
            e.preventDefault();
            const i = r * align.length + c + (e.shiftKey ? -1 : 1);
            if (i >= 0) go(Math.floor(i / align.length), i % align.length);
          } else if (e.key === 'Enter') { e.preventDefault(); go(r + 1, c); }
          else if (e.key === 'Escape') { e.preventDefault(); finish(false); view.focus(); }
        });
        td.replaceChildren(box);
        box.focus(); box.select();
      };
      const td = el(r ? 'td' : 'th', { 'data-cell': `${r}-${c}`, tabindex: '0', onfocus: edit,
        onmousedown: e => { if (e.target.closest('a')) e.preventDefault(); }, // follow the link, don't edit
        style: align[c] === 'r' ? 'text-align:right' : align[c] === 'lr' ? 'text-align:center' : null });
      show();
      return td;
    };
    const btn = (label, title, fn) => el('button', { type: 'button', title, 'aria-label': title, onmousedown: e => e.preventDefault(), onclick: fn }, label);
    let last = [0, 0];
    wrap.addEventListener('focusin', e => { const d = e.target.closest('[data-cell]'); if (d) last = d.dataset.cell.split('-').map(Number); });
    const settle = fn => () => { wrap.settle?.(); fn(); };
    wrap.append(
      el('table', {},
        el('thead', {}, el('tr', {}, rows[0].map((_, c) => cell(0, c)))),
        el('tbody', {}, rows.slice(1).map((r, i) => el('tr', {}, r.map((_, c) => cell(i + 1, c)))))),
      el('div', { class: 'md-table-tools' },
        btn('+ Row', 'Add a row below', settle(() => addRow(last[0] + 1))),
        btn('+ Column', 'Add a column to the right', settle(() => {
          rows.forEach(r => r.splice(last[1] + 1, 0, '')); align.splice(last[1] + 1, 0, ''); commit([last[0], last[1] + 1]);
        })),
        btn('− Row', 'Delete this row', settle(() => { if (last[0]) { rows.splice(last[0], 1); commit([last[0] - 1, last[1]]); } })),
        btn('− Column', 'Delete this column', settle(() => {
          if (align.length > 1) { rows.forEach(r => r.splice(last[1], 1)); align.splice(last[1], 1); commit([last[0], Math.max(0, last[1] - 1)]); }
        })),
        btn('Source', 'Edit as Markdown text', settle(() => {
          const p = view.posAtDOM(wrap);
          view.focus();
          view.dispatch({ selection: { anchor: p + 1 }, effects: showSource.of(null) });
        }))));
    return wrap;
  }
}

// --- live preview --------------------------------------------------------------
const fmField = StateField.define({
  create: s => frontmatterEnd(s.doc.toString()),
  update: (v, tr) => tr.docChanged ? frontmatterEnd(tr.newDoc.toString()) : v,
});
const tableField = hooks => {
  const build = state => {
    const out = [], head = state.selection.main, fm = state.field(fmField);
    for (let n = syntaxTree(state).topNode.firstChild; n; n = n.nextSibling) {
      if (n.name !== 'Table' || n.from < fm) continue;
      const from = state.doc.lineAt(n.from).from, to = state.doc.lineAt(n.to).to;
      if (head.to > from && head.from <= to) continue; // being edited as text
      out.push(Decoration.replace({ widget: new Table(state.sliceDoc(from, to), hooks), block: true }).range(from, to));
    }
    return Decoration.set(out);
  };
  return StateField.define({
    create: build,
    update(v, tr) {
      return tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState) ? build(tr.state) : v;
    },
    provide: f => EditorView.decorations.from(f),
  });
};

const hide = Decoration.replace({});
const lineDeco = c => Decoration.line({ class: c });
const MARKS = { StrongEmphasis: 'md-strong', Emphasis: 'md-em', Strikethrough: 'md-strike', InlineCode: 'md-code', Highlight: 'md-mark' };
const MARK_CHILDREN = new Set(['EmphasisMark', 'StrikethroughMark', 'CodeMark', 'HighlightMark']);

function decorate(view, hooks) {
  const { state } = view, { doc } = state, out = [];
  const focus = view.hasFocus, sel = state.selection.ranges;
  const touches = (a, b) => focus && sel.some(r => r.from <= b && r.to >= a);
  const onLine = pos => { const l = doc.lineAt(pos); return touches(l.from, l.to); };
  const oneLine = (a, b) => b <= doc.lineAt(a).to;
  const add = (d, a, b = a) => { if (d.spec.class && d.spec.widget === undefined && a === b) out.push(d.range(a)); else if (b > a) out.push(d.range(a, b)); };
  const hideRange = (a, b) => { if (oneLine(a, b)) add(hide, a, b); };
  const eachLine = (a, b, fn) => { for (let l = doc.lineAt(Math.max(a, view.viewport.from)); ; l = doc.lineAt(l.to + 1)) { fn(l); if (l.to >= Math.min(b, view.viewport.to) || l.to >= doc.length) break; } };
  const fm = state.field(fmField);
  if (fm && view.viewport.from < fm) eachLine(0, fm, l => add(lineDeco('md-fm'), l.from));

  const { from, to } = view.viewport;
  syntaxTree(state).iterate({ from, to, enter(n) {
    const name = n.name;
    if (name === 'Document') return;
    if (n.from < fm) return false;
    if (name === 'Table') return !!touches(n.from, n.to);
    let m;
    if ((m = /^ATXHeading(\d)|^SetextHeading(\d)/.exec(name))) {
      eachLine(n.from, n.to, l => add(lineDeco(`md-h md-h${m[1] || m[2]}`), l.from));
    } else if (name === 'HeaderMark') {
      if (onLine(n.from)) return;
      const l = doc.lineAt(n.from);
      if (n.from - l.from < 4 && /^\s*#/.test(l.text)) hideRange(n.from, Math.min(l.to, n.to + (/^\s+/.exec(doc.sliceString(n.to, l.to))?.[0].length || 0)));
      else hideRange(n.from, n.to);
    } else if (MARKS[name]) {
      add(Decoration.mark({ class: MARKS[name] }), n.from, n.to);
      if (!touches(n.from, n.to)) for (let c = n.node.firstChild; c; c = c.nextSibling) if (MARK_CHILDREN.has(c.name)) hideRange(c.from, c.to);
    } else if (name === 'Escape') {
      if (!touches(n.from, n.to)) hideRange(n.from, n.from + 1);
    } else if (name === 'Link' || name === 'Autolink') {
      const url = n.node.getChild('URL');
      const label = doc.sliceString(n.from, n.to);
      if (!url) return; // [plain brackets] stay as text
      add(Decoration.mark({ class: 'link md', attributes: { 'data-link': doc.sliceString(url.from, url.to), title: doc.sliceString(url.from, url.to) } }), n.from, n.to);
      if (touches(n.from, n.to)) return;
      if (name === 'Autolink') { hideRange(n.from, n.from + 1); hideRange(n.to - 1, n.to); return false; }
      const marks = n.node.getChildren('LinkMark');
      if (marks.length > 1 && label.length > 4 && marks[1].from > marks[0].to) { hideRange(n.from, marks[0].to); hideRange(marks[1].from, n.to); }
    } else if (name === 'URL') {
      if (n.node.parent.name !== 'Link' && n.node.parent.name !== 'Autolink' && n.node.parent.name !== 'Image') {
        const u = doc.sliceString(n.from, n.to);
        add(Decoration.mark({ class: 'link md', attributes: { 'data-link': u } }), n.from, n.to);
      }
    } else if (name === 'Image') {
      const s = doc.sliceString(n.from, n.to), u = n.node.getChild('URL');
      if (u && !touches(n.from, n.to) && oneLine(n.from, n.to)) {
        add(Decoration.replace({ widget: new Picture(doc.sliceString(u.from, u.to).replace(/^<|>$/g, ''), /^!\[([^\]]*)/.exec(s)?.[1] || '', hooks) }), n.from, n.to);
        return false;
      }
    } else if (name === 'Tag') {
      for (let p = n.node.parent; p; p = p.parent) if (/Link|Image/.test(p.name)) return;
      const tag = doc.sliceString(n.from + 1, n.to);
      // While the cursor is on it, it's plain text again; Ctrl+click still follows it.
      add(Decoration.mark({ class: touches(n.from, n.to) ? 'md-tag-live' : 'md-tag', attributes: { 'data-tag': tag, title: `Notes tagged #${tag}` } }), n.from, n.to);
    } else if (name === 'WikiLink') {
      const s = doc.sliceString(n.from, n.to);
      const w = new RegExp(`^${WIKILINK.source}$`).exec(s);
      if (!w) return;
      const target = w[2].trim() + (w[3] || '');
      const live = touches(n.from, n.to);
      if (w[1] && /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i.test(w[2].trim())) {
        if (!live) add(Decoration.replace({ widget: new Picture(w[2].trim(), w[4] || '', hooks) }), n.from, n.to);
        return;
      }
      const missing = w[2].trim() && !hooks.exists(w[2].trim());
      add(Decoration.mark({ class: `link wiki${missing ? ' missing' : ''}`, attributes: { 'data-wiki': target, title: missing ? `Create “${target}”` : target } }), n.from, n.to);
      if (live) return;
      const start = n.from + (w[4] ? s.indexOf('|') + 1 : w[1].length + 2);
      hideRange(n.from, start); hideRange(n.to - 2, n.to);
    } else if (name === 'ListItem') {
      const task = n.node.getChild('Task'), mark = n.node.getChild('ListMark');
      const l = doc.lineAt(n.from);
      const indent = /^[\s>]*/.exec(l.text)[0].length;
      if (l.from >= from - 1e3) add(Decoration.line({ class: 'md-li', attributes: { style: `--indent:${indent}` } }), l.from);
      if (!mark) return;
      const marker = task?.getChild('TaskMarker');
      if (marker) {
        const st = doc.sliceString(marker.from + 1, marker.to - 1);
        if (/[xX-]/.test(st)) add(Decoration.mark({ class: 'md-done' }), Math.min(marker.to + 1, l.to), l.to);
        if (!touches(mark.from, marker.to - 1)) {
          hideRange(mark.from, marker.from);
          add(Decoration.replace({ widget: new Checkbox(st, hooks) }), marker.from, marker.to);
        }
      } else if (n.node.parent.name === 'BulletList' && !touches(mark.from, mark.to)) add(Decoration.replace({ widget: new Bullet() }), mark.from, mark.to);
    } else if (name === 'Blockquote') {
      if (n.node.parent.name === 'Blockquote') return;
      const c = /^\s*>\s*\[!(\w+)\]/.exec(doc.lineAt(n.from).text);
      eachLine(n.from, n.to, l => add(lineDeco(`md-quote${c ? ` md-callout co-${c[1].toLowerCase()}` : ''}`), l.from));
    } else if (name === 'QuoteMark') {
      if (!onLine(n.from)) hideRange(n.from, Math.min(doc.lineAt(n.from).to, n.to + (doc.sliceString(n.to, n.to + 1) === ' ' ? 1 : 0)));
    } else if (name === 'FencedCode') {
      eachLine(n.from, n.to, l => add(lineDeco(`md-pre${l.from <= n.from ? ' first' : ''}${l.to >= n.to ? ' last' : ''}`), l.from));
      return true;
    } else if (name === 'CodeMark' || name === 'CodeInfo') {
      if (n.node.parent.name === 'FencedCode') add(Decoration.mark({ class: 'md-dim' }), n.from, n.to);
    } else if (name === 'HorizontalRule') {
      if (!onLine(n.from)) add(Decoration.replace({ widget: new Rule() }), n.from, n.to);
    }
  } });
  return Decoration.set(out, true);
}

const preview = hooks => [tableField(hooks), ViewPlugin.fromClass(class {
  constructor(v) { this.decorations = decorate(v, hooks); }
  update(u) {
    if (u.docChanged || u.selectionSet || u.viewportChanged || u.focusChanged || syntaxTree(u.state) !== syntaxTree(u.startState))
      this.decorations = decorate(u.view, hooks);
  }
}, { decorations: v => v.decorations })];

// --- commands --------------------------------------------------------------------
export function toggleTaskAt(view, pos, hooks) {
  const l = view.state.doc.lineAt(pos);
  const r = toggleTask(l.text, ymd(new Date()));
  if (!r) return false;
  view.dispatch({ changes: { from: l.from, to: l.to, insert: r.lines.join('\n') }, userEvent: 'input.task' });
  if (r.unsupportedRecur) hooks.notify(`No next task was created: “${r.unsupportedRecur}” isn’t a repeat rule this app knows.`);
  return true;
}
export const wrap = (a, b = a) => view => {
  view.dispatch(view.state.changeByRange(r => {
    const s = view.state, inner = s.sliceDoc(r.from, r.to);
    const single = a.length === 1 && s.sliceDoc(r.from - 2, r.from) === a + a;
    if (!single && s.sliceDoc(r.from - a.length, r.from) === a && s.sliceDoc(r.to, r.to + b.length) === b)
      return { changes: [{ from: r.from - a.length, to: r.from }, { from: r.to, to: r.to + b.length }], range: EditorSelection.range(r.from - a.length, r.to - a.length) };
    return { changes: { from: r.from, to: r.to, insert: a + inner + b }, range: EditorSelection.range(r.from + a.length, r.to + a.length) };
  }), { userEvent: 'input' });
  view.focus();
  return true;
};
const PREFIX = /^(\s*)(#{1,6}\s+|>\s+|(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?)?/;
/** Swap the block marker of every selected line; the same marker again removes it. */
export const block = prefix => view => {
  const { state } = view, changes = [];
  let n = 0;
  const r = state.selection.main;
  for (let p = r.from; p <= r.to;) {
    const l = state.doc.lineAt(p);
    const m = PREFIX.exec(l.text);
    const want = prefix === '1. ' ? `${++n}. ` : prefix;
    const from = l.from + m[1].length;
    changes.push({ from, to: from + (m[2] || '').length, insert: m[2] === want ? '' : want });
    p = l.to + 1;
  }
  const set = state.changes(changes);
  view.dispatch({ changes: set, selection: { anchor: set.mapPos(r.anchor, 1), head: set.mapPos(r.head, 1) }, userEvent: 'input' });
  view.focus();
  return true;
};
export const insertBlock = (text, cursor = text.length) => view => {
  const l = view.state.doc.lineAt(view.state.selection.main.head);
  const at = l.to, pre = l.text.trim() ? '\n\n' : '';
  view.dispatch({ changes: { from: at, insert: pre + text }, selection: { anchor: at + pre.length + cursor }, scrollIntoView: true, userEvent: 'input' });
  view.focus();
  return true;
};
export const TABLE = '| Column 1 | Column 2 |\n| -------- | -------- |\n|          |          |\n\n';
export const link = view => {
  const r = view.state.selection.main, s = view.state.sliceDoc(r.from, r.to);
  const url = /^https?:\/\/\S+$/.test(s);
  view.dispatch({ changes: { from: r.from, to: r.to, insert: url ? `[](${s})` : `[${s}]()` }, selection: { anchor: r.from + (url || !s ? 1 : s.length + 3) } });
  view.focus();
  return true;
};
export const due = date => view => {
  const l = view.state.doc.lineAt(view.state.selection.main.head);
  const base = parseTask(l.text) ? l.text : l.text.replace(PREFIX, (_, a) => `${a}- [ ] `);
  const next = setDue(base, date);
  view.dispatch({ changes: { from: l.from, to: l.to, insert: next }, selection: { anchor: l.from + next.length } });
  return true;
};

// --- completion -----------------------------------------------------------------
const slashItems = hooks => {
  const today = ymd(new Date());
  return [
    ['Heading 1', 'Large heading', block('# ')], ['Heading 2', 'Medium heading', block('## ')], ['Heading 3', 'Small heading', block('### ')],
    ['Task', 'To-do with a checkbox', block('- [ ] ')], ['Bullet list', '', block('- ')], ['Numbered list', '', block('1. ')],
    ['Quote', '', block('> ')], ['Table', '', insertBlock(TABLE, TABLE.length)], ['Code block', '', insertBlock('```\n\n```', 4)], ['Divider', '', insertBlock('---\n')],
    ['Due today', today, due(today)], ['Due tomorrow', addDays(today, 1), due(addDays(today, 1))], ['Due next week', addDays(today, 7), due(addDays(today, 7))],
    ['Template', 'Insert a template', () => hooks.pickTemplate()],
  ].map(([label, detail, run]) => ({
    label: `/${label}`, displayLabel: label, detail,
    apply: (view, _c, from, to) => { view.dispatch({ changes: { from, to } }); run(view); },
  }));
};
const completions = hooks => ctx => {
  const w = ctx.matchBefore(/\[\[[^\[\]\n|#]*/);
  if (w) return { from: w.from + 2, validFor: /^[^\[\]|#]*$/, options: hooks.noteNames().map(([label, detail]) => ({
    label, detail,
    apply: (view, _c, from, to) => {
      const closed = view.state.sliceDoc(to, to + 2) === ']]';
      view.dispatch({ changes: { from, to, insert: label + (closed ? '' : ']]') }, selection: { anchor: from + label.length + 2 } });
    },
  })) };
  const s = ctx.matchBefore(/(?:^|\s)\/[\w ]{0,14}/);
  if (s && !/`{3}/.test(ctx.state.doc.lineAt(ctx.pos).text)) {
    const inCode = /Code/.test(syntaxTree(ctx.state).resolveInner(ctx.pos, -1).name);
    if (!inCode) return { from: s.from + s.text.indexOf('/'), options: slashItems(hooks), validFor: /^\/[\w ]*$/ };
  }
  const h = ctx.matchBefore(/(?:^|\s)#[\p{L}\p{N}_/-]+/u);
  if (h) return { from: h.from + h.text.indexOf('#') + 1, options: hooks.tagNames().map(label => ({ label })) };
  return null;
};

// --- the editor -------------------------------------------------------------------
const sourceStyle = HighlightStyle.define([
  { tag: t.heading, fontWeight: '650' }, { tag: t.strong, fontWeight: '650' }, { tag: t.emphasis, fontStyle: 'italic' },
  { tag: [t.processingInstruction, t.url, t.meta], class: 'md-dim' },
]);

export function makeState(text, { hooks, source }) {
  const links = EditorView.domEventHandlers({
    mousedown(e, view) {
      if (e.button) return false;
      const a = e.target.closest?.('[data-wiki],[data-link],[data-tag]');
      if (!a || !view.contentDOM.contains(a)) return false;
      const pos = view.posAtDOM(a), sel = view.state.selection.main;
      const editing = view.hasFocus && sel.from <= pos + a.textContent.length && sel.to >= pos;
      if (editing && !(e.ctrlKey || e.metaKey)) return false;
      e.preventDefault();
      if (a.dataset.tag != null) hooks.onLink(a.dataset.tag, 'tag');
      else hooks.onLink(a.dataset.wiki ?? a.dataset.link, a.dataset.wiki != null ? 'wiki' : 'md');
      return true;
    },
    paste(e, view) {
      const f = [...e.clipboardData.files].find(f => f.type.startsWith('image/'));
      if (!f || e.clipboardData.getData('text/plain')) return false;
      e.preventDefault(); hooks.addImage(f, view); return true;
    },
    drop(e, view) {
      const f = [...e.dataTransfer.files];
      if (!f.length) return false;
      e.preventDefault();
      for (const i of f.filter(f => f.type.startsWith('image/'))) hooks.addImage(i, view);
      return true;
    },
  });
  return EditorState.create({ doc: text, extensions: [
    EditorState.lineSeparator.of('\n'),
    EditorView.lineWrapping, history(), drawSelection(), dropCursor(), closeBrackets(), search({ top: true }),
    markdown({ base: markdownLanguage, extensions: [extraSyntax], completeHTMLTags: false, pasteURLAsLink: true }),
    syntaxHighlighting(sourceStyle), fmField, source ? EditorView.editorAttributes.of({ class: 'source' }) : preview(hooks),
    autocompletion({ override: [completions(hooks)], icons: false }),
    placeholder('Start writing, or type / for blocks'),
    // Cloud spell-check and writing assistants would send note text elsewhere.
    EditorView.contentAttributes.of({ spellcheck: 'false', autocorrect: 'off', 'data-gramm': 'false', 'data-ms-editor': 'false', 'aria-label': 'Note text' }),
    links,
    keymap.of([
      { key: 'Mod-b', run: wrap('**') }, { key: 'Mod-i', run: wrap('*') }, { key: 'Mod-k', run: link },
      { key: 'Mod-Enter', run: v => toggleTaskAt(v, v.state.selection.main.head, hooks) || block('- [ ] ')(v) },
      ...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, ...defaultKeymap, indentWithTab,
    ]),
    EditorView.updateListener.of(u => { if (u.docChanged) hooks.onChange(u); }),
  ] });
}
export { EditorView };
