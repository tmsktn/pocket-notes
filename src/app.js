import { Vault, Conflict, dirname, basename, stem, join } from './vault.js';
import { EditorView, makeState, el, renderInline, wrap, block, insertBlock, link, TABLE } from './editor.js';
import { Book, embedded, choose } from './book.js';
import { createZip } from './zip.js';
import { tagsIn, tagMatches, isTagQuery } from './markdown.js';
import { ymd, addDays, parseYmd, toggleTask, setDue, retargetLinks, fillTemplate, badPath } from './markdown.js';

const $ = id => document.getElementById(id);
const prefs = { theme: 'auto', daily: '', templates: 'Templates', inbox: 'Inbox.md', aside: true, ...JSON.parse(localStorage.getItem('pocket-notes') || '{}') };
const savePrefs = () => localStorage.setItem('pocket-notes', JSON.stringify(prefs));
const applyTheme = () => { document.documentElement.dataset.theme = prefs.theme; };

let vault, view, path = null, dirty = false, timer, source = false, screen = 'welcome';
let saving = Promise.resolve();
let back = [], forward = [];
const closed = new Set(), states = new Map(), urls = new Map();

// --- remembering the folder between visits ------------------------------------
const idb = (mode, fn) => new Promise((res, rej) => {
  const o = indexedDB.open('pocket-notes', 1);
  o.onupgradeneeded = () => o.result.createObjectStore('kv');
  o.onerror = () => rej(o.error);
  o.onsuccess = () => {
    const tx = o.result.transaction('kv', mode), r = fn(tx.objectStore('kv'));
    tx.oncomplete = () => { res(r.result); o.result.close(); };
    tx.onerror = () => rej(tx.error);
  };
});

// --- small UI helpers -------------------------------------------------------------
function toast(msg, action, fn) {
  const t = el('div', { class: 'toast', role: 'status' }, msg, action && el('button', { onclick: () => { t.remove(); fn(); } }, action));
  $('toasts').append(t);
  setTimeout(() => t.remove(), 9000);
}
const fail = e => {
  console.error(e);
  if (e?.name === 'NotAllowedError' && vault?.kind === 'folder') toast('The browser no longer has access to this folder.', 'Reconnect', () => connect(vault.root));
  else if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError') policyHelp(e);
  else toast(e?.message || String(e));
};
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { fail(e); } };

function dialog(build) {
  const d = el('dialog', { onclose: () => d.remove(), onclick: e => { if (e.target === d) d.close(); } });
  d.append(...[build(d)].flat());
  document.body.append(d);
  d.showModal();
  return d;
}
const ask = (title, value, action) => new Promise(res => {
  let out = null;
  const input = el('input', { value, 'aria-label': title });
  const d = dialog(d => el('form', { onsubmit: e => { e.preventDefault(); out = input.value.trim(); d.close(); } },
    el('h2', {}, title), input,
    el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => d.close() }, 'Cancel'), el('button', { class: 'primary' }, action))));
  d.addEventListener('close', () => res(out || null));
  input.select();
});
const confirmBox = (title, body, action) => new Promise(res => {
  let ok = false;
  const d = dialog(d => [el('h2', {}, title), el('p', {}, body), el('div', { class: 'row' },
    el('button', { onclick: () => d.close() }, 'Cancel'), el('button', { class: 'primary', onclick: () => { ok = true; d.close(); } }, action))]);
  d.addEventListener('close', () => res(ok));
});
/** Filterable list used for quick open and templates. items(query) -> [{label, detail, run}] */
function picker(label, items) {
  let sel = 0, cur = [];
  const list = el('ul', { role: 'listbox' });
  const draw = () => {
    cur = items(input.value.trim()).slice(0, 60);
    sel = Math.max(0, Math.min(sel, cur.length - 1));
    list.replaceChildren(...cur.map((it, i) => el('li', { role: 'option', 'aria-selected': String(i === sel), onclick: () => choose(i) }, el('span', {}, it.label), el('small', {}, it.detail || ''))));
    list.children[sel]?.scrollIntoView({ block: 'nearest' });
  };
  const choose = i => { const it = cur[i]; if (it) { d.close(); it.run(); } };
  const input = el('input', { placeholder: label, 'aria-label': label, oninput: () => { sel = 0; draw(); }, onkeydown: e => {
    if (e.key === 'ArrowDown') sel++; else if (e.key === 'ArrowUp') sel--; else if (e.key === 'Enter') { e.preventDefault(); return choose(sel); } else return;
    e.preventDefault(); draw();
  } });
  const d = dialog(() => [input, list]);
  d.classList.add('picker');
  draw(); input.focus();
}

// --- opening notes ---------------------------------------------------------------------
const policyHelp = e => toast(`Edge won’t let this page open folders on this computer (${e.name}), usually because of a company policy. Your notes can live in this browser instead.`, 'Use browser storage', openBook);
const pick = guard(async () => {
  let h;
  try { h = await window.showDirectoryPicker({ id: 'pocket-notes', mode: 'readwrite' }); }
  catch (e) { if (e.name !== 'AbortError') policyHelp(e); return; }
  await connect(h);
});
const connect = guard(async handle => {
  let ok;
  try { ok = await handle.requestPermission({ mode: 'readwrite' }) === 'granted'; }
  catch (e) { return policyHelp(e); }
  if (!ok) return toast('Folder access was not granted.', 'Use browser storage', openBook);
  const v = new Vault(handle);
  v.kind = 'folder';
  await enter(v);
  await idb('readwrite', s => s.put(handle, 'vault')).catch(() => {});
});
/** Show a vault, folder or notebook, after reading it. */
async function enter(v) {
  if (vault) { settleCell(); await flush(); }
  $('app').replaceChildren(el('main', { class: 'welcome' }, el('p', { id: 'progress' }, 'Reading notes…')));
  try { await v.scan(n => { if (n % 50 === 0) $('progress').textContent = `Reading notes… ${n}`; }); }
  catch (e) { welcome(); throw e; }
  vault = v; path = null; dirty = false; back = []; forward = []; states.clear(); closed.clear();
  urls.forEach(u => URL.revokeObjectURL(u)); urls.clear();
  localStorage.setItem('pocket-notes-mode', v.kind);
  shell();
  const last = localStorage.getItem(`pocket-notes-last-${v.kind}`);
  if (last && vault.notes.has(last)) await open(last); else showTasks();
}

const book = new Book();
let bookReady = null, storage = false;
const openBook = guard(async () => {
  if (vault?.kind === 'book') return;
  bookReady ??= (async () => {
    const emb = embedded();
    let pickFrom = choose(emb, storage ? book.stored : null);
    if (pickFrom === 'ask') pickFrom = await askWhich(emb);
    if (pickFrom === 'stored') book.useStored();
    else if (pickFrom === 'file') await book.useEmbedded(emb);
    book.watch();
    book.onState = e => { if (e) fail(new Error(`Couldn’t store your latest changes in this browser: ${e.message}. Save to file now (Ctrl+S).`)); drawFileState(); };
    if (!storage) toast('This browser won’t keep notes for this page. Save to file (Ctrl+S) before you close it.');
    else navigator.storage?.persist?.().catch(() => {});
  })();
  await bookReady;
  const v = new Vault(book.store.root());
  v.kind = 'book';
  await enter(v);
});
async function askWhich(emb) {
  const when = new Date(emb.savedAt).toLocaleString();
  let choice = 'stored';
  await new Promise(res => {
    const d = dialog(d => [el('h2', {}, 'Which notes do you want?'),
      el('p', {}, `This file holds notes saved on ${when}. This browser has changes that were never saved to a file.`),
      el('div', { class: 'row' },
        el('button', { onclick: () => { choice = 'file'; d.close(); } }, 'Open the file’s notes'),
        el('button', { class: 'primary', onclick: () => d.close() }, 'Keep this browser’s notes'))]);
    d.addEventListener('close', res);
  });
  if (choice === 'file') {
    // Nothing gets thrown away: the browser's copy is downloaded first.
    book.useStored();
    await download(await zipOf([...book.store.files].map(([p, f]) => ({ name: p, blob: new Blob([f.data]) }))), `Notes from this browser ${ymd(new Date())}.zip`);
    toast('The browser’s previous notes were downloaded as a .zip, just in case.');
  }
  return choice;
}

function welcome(handle) {
  screen = 'welcome';
  const can = 'showDirectoryPicker' in window;
  $('app').replaceChildren(el('main', { class: 'welcome' },
    el('h1', {}, 'Pocket Notes'),
    el('p', {}, 'Notes and tasks in plain Markdown.'),
    el('div', { class: 'row' },
      handle && can && el('button', { class: 'primary', onclick: () => connect(handle) }, `Open “${handle.name}”`),
      el('button', { class: handle && can ? '' : 'primary', onclick: openBook }, 'Keep notes in this browser'),
      can && el('button', { onclick: pick }, handle ? 'Choose another folder' : 'Open a folder')),
    el('p', { class: 'fine' }, 'In this browser, notes save as you type. Use Save to file to keep a copy of this page with your notes inside, as TiddlyWiki does. A folder keeps each note as a .md file, but company laptops often block it.'),
    el('p', { class: 'fine' }, `Version ${VERSION}. This page cannot make network requests: its security policy blocks them.`)));
}

// --- notebook files: save, import, export -------------------------------------------------
async function download(blob, name) {
  const url = URL.createObjectURL(blob), a = el('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60e3);
}
const zipOf = files => createZip(files);
const saveFile = guard(async () => {
  settleCell();
  await flush();
  await book.writing;
  const savedAt = Date.now();
  await download(new Blob([book.toHtml(savedAt)], { type: 'text/html' }), 'notes.html');
  await book.markSavedToFile(savedAt);
  drawFileState();
  toast('Downloaded notes.html with all your notes inside. Open the newest copy next time; older copies can be deleted.');
});
const exportZip = guard(async () => {
  settleCell();
  await flush();
  const all = [...vault.notes, ...vault.assets].filter(([p]) => !p.startsWith('.trash/'));
  const files = await Promise.all(all.map(async ([p, r]) => ({ name: p, blob: await (r.handle || r).getFile() })));
  await download(await zipOf(files), `${vault.kind === 'book' ? 'Notes' : vault.root.name} ${ymd(new Date())}.zip`);
});
const KEEP = /\.(md|markdown|png|jpe?g|gif|webp|svg|bmp|avif|pdf)$/i;
function importInto(folder) {
  const input = el('input', { type: 'file', multiple: true, webkitdirectory: folder, accept: folder ? null : '.md,.markdown,image/*,.pdf' });
  input.addEventListener('change', guard(async () => {
    const list = [], skipped = [];
    for (const f of input.files) {
      const parts = (f.webkitRelativePath || f.name).split('/');
      if (f.webkitRelativePath) parts.shift(); // the chosen folder itself
      const p = parts.join('/');
      const hidden = parts.some(x => x.startsWith('.')) && !p.startsWith('.foam/templates/');
      if (hidden) continue;
      if (!KEEP.test(p) || badPath(p)) { skipped.push(p); continue; }
      list.push([p, f]);
    }
    if (!list.length) return toast('No Markdown notes or images were found there.');
    const clash = list.filter(([p]) => vault.notes.has(p) || vault.assets.has(p)).length;
    if (clash && !await confirmBox(`Replace ${clash} ${clash === 1 ? 'note' : 'notes'}?`, `${clash} of the ${list.length} files already exist here and will be replaced by the imported versions.`, 'Import and replace')) return;
    settleCell();
    await flush();
    for (const [p, f] of list) {
      if (p.includes('/')) book.store.addDir(p.slice(0, p.lastIndexOf('/')));
      book.store.put(p, new Uint8Array(await f.arrayBuffer()));
    }
    await book.persist();
    states.clear();
    await rescan();
    if (path && vault.notes.has(path)) loadDisk(path);
    toast(`Imported ${list.length} ${list.length === 1 ? 'file' : 'files'}.${skipped.length ? ` Skipped ${skipped.length} that aren’t notes or images.` : ''}`);
  }));
  input.click();
}
function notebookMenu() {
  const act = (label, detail, run) => ({ label, detail, run: guard(run) });
  const all = vault.kind === 'book' ? [
    act('Save to file', 'Downloads notes.html with your notes inside (Ctrl+S)', saveFile),
    act('Import a folder', 'Copies .md notes and images from an Obsidian or Foam folder', () => importInto(true)),
    act('Import files', 'Copies chosen .md notes and images', () => importInto(false)),
    act('Export as .zip', 'Every note as a .md file', exportZip),
    'showDirectoryPicker' in window && act('Work in a folder instead', 'Each note is a file on disk; may be blocked on company laptops', pick),
  ] : [
    act('Choose another folder', '', pick),
    act('Export as .zip', 'Every note as a .md file', exportZip),
    act('Use notes stored in this browser', '', openBook),
  ];
  picker('Notebook', q => all.filter(a => a && a.label.toLowerCase().includes(q.toLowerCase())));
}
function drawFileState() {
  const b = $('filestate');
  if (!b) return;
  b.hidden = vault.kind !== 'book';
  const unsaved = book.unsavedToFile;
  b.classList.toggle('unsaved', unsaved);
  b.lastChild.textContent = unsaved ? 'Save to file' : 'Saved to file';
  b.title = unsaved ? 'You have changes that aren’t in a saved file yet (Ctrl+S)' : `Last saved to file ${new Date(book.meta.savedToFileAt).toLocaleString()}`;
}

// --- layout -----------------------------------------------------------------------------
const ICONS = {
  new: 'M12 5v14M5 12h14', today: 'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4', tasks: 'M4 7l2 2 3-4M4 16l2 2 3-4M13 7h7M13 17h7',
  quote: 'M5 5v14M10 8h9M10 12h9M10 16h6', link: 'M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1',
  table: 'M4 5h16v14H4zM4 10h16M4 14.500h16M12 5v14', ul: 'M9 6h11M9 12h11M9 18h11M4.500 6h.01M4.500 12h.01M4.500 18h.01', check: 'M4 4h16v16H4zM8 12l3 3 5-6',
  aside: 'M4 5h16v14H4zM15 5v14', gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4', back: 'M14 6l-6 6 6 6', fwd: 'M10 6l6 6-6 6', dots: 'M6 12h.01M12 12h.01M18 12h.01',
  code: 'M9 7l-5 5 5 5M15 7l5 5-5 5', tag: 'M4 4h7l9 9-7 7-9-9zM8 8h.01', save: 'M12 4v11M7 10l5 5 5-5M5 20h14', folder: 'M3 6h6l2 2h10v11H3z',
};
function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(s.namespaceURI, 'path');
  p.setAttribute('d', ICONS[name]); s.append(p);
  return s;
}
const ib = (name, title, fn, id) => el('button', { class: 'icon', title, 'aria-label': title.replace(/ \(.*/, ''), id, onclick: fn, onmousedown: e => e.preventDefault() }, ICONS[name] ? icon(name) : el('b', {}, name));

function shell() {
  const run = cmd => () => view && cmd(view);
  $('app').replaceChildren(el('div', { class: 'shell', id: 'shell' },
    el('nav', { 'aria-label': 'Notes' },
      el('header', {}, el('button', { class: 'vault', title: 'Save, import, export', onclick: notebookMenu }, vault.kind === 'book' ? 'Notes in this browser' : vault.root.name, el('span', { 'aria-hidden': 'true' }, ' ▾')), ib('gear', 'Settings', settings)),
      el('input', { id: 'search', type: 'search', placeholder: 'Search', 'aria-label': 'Search notes', title: 'Search (Ctrl+Shift+F)', oninput: drawTree }),
      el('button', { class: 'go', id: 'go-tasks', onclick: guard(async () => { await flush(); showTasks(); }) }, icon('tasks'), 'Tasks', el('span', { id: 'count' })),
      el('button', { class: 'go', title: 'Alt+D', onclick: openDaily }, icon('today'), 'Today’s note'),
      el('button', { class: 'go', title: 'Alt+N', onclick: () => newNote() }, icon('new'), 'New note'),
      el('button', { class: 'go', title: 'Every tag in your notes', onclick: () => searchTag('') }, icon('tag'), 'Tags'),
      el('div', { id: 'tree' }),
      el('button', { class: 'go', id: 'filestate', onclick: saveFile }, icon('save'), el('span'))),
    el('main', {},
      el('div', { class: 'bar', id: 'bar' },
        ib('back', 'Back (Alt+Left)', () => travel(back, forward)), ib('fwd', 'Forward (Alt+Right)', () => travel(forward, back)),
        el('div', { class: 'tools', id: 'tools', role: 'toolbar', 'aria-label': 'Formatting' },
          ib('H1', 'Heading 1', run(block('# '))), ib('H2', 'Heading 2', run(block('## '))),
          ib('B', 'Bold (Ctrl+B)', run(wrap('**'))), ib('I', 'Italic (Ctrl+I)', run(wrap('*'))), ib('S', 'Strikethrough', run(wrap('~~'))),
          ib('code', 'Code', run(wrap('`'))), ib('link', 'Link (Ctrl+K)', run(link)),
          ib('check', 'Task (Ctrl+Enter)', run(block('- [ ] '))), ib('ul', 'Bullet list', run(block('- '))),
          ib('quote', 'Quote', run(block('> '))), ib('table', 'Table', run(insertBlock(TABLE)))),
        el('span', { id: 'status', role: 'status' }),
        ib('dots', 'Note actions', noteMenu, 'more'), ib('aside', 'Outline and backlinks', () => { prefs.aside = !prefs.aside; savePrefs(); drawAside(); })),
      el('div', { id: 'body' })),
    el('aside', { id: 'aside', 'aria-label': 'Outline and backlinks' })));
  drawTree(); drawFileState();
}
const setStatus = (s, bad) => { const n = $('status'); if (n) { n.textContent = s; n.className = bad ? 'bad' : ''; } };
const visible = () => [...vault.notes].filter(([p]) => !p.startsWith('.'));

function drawTree() {
  const q = $('search').value.trim().toLowerCase(), box = $('tree');
  const open = allTasks().filter(t => t.due && t.due <= ymd(new Date())).length;
  $('count').textContent = open || '';
  $('count').title = open ? `${open} due or overdue` : '';
  $('go-tasks').ariaCurrent = screen === 'tasks' ? 'page' : null;
  if (q === '#') return drawTags(box);
  if (q) {
    const hits = [], byTag = isTagQuery(q);
    for (const [p, r] of visible()) {
      if (byTag) {
        if ([...r.meta.tags].some(t => tagMatches(t, q))) hits.push({ p, i: tagAt(r.text, q), score: 0 });
        continue;
      }
      const name = p.toLowerCase().includes(q), i = r.text.toLowerCase().indexOf(q);
      if (name || i >= 0) hits.push({ p, i, score: name ? 0 : 1 });
    }
    hits.sort((a, b) => a.score - b.score || a.p.localeCompare(b.p));
    box.replaceChildren(...(hits.length ? hits.slice(0, 200).map(({ p, i }) => {
      const t = vault.notes.get(p).text, s = Math.max(0, i - 25);
      return el('button', { class: 'hit', onclick: () => open_(p, i >= 0 ? { pos: i, len: q.length } : {}) }, stem(p),
        i >= 0 && el('small', {}, (s ? '…' : '') + t.slice(s, i).replace(/\s+/g, ' '), el('mark', {}, t.slice(i, i + q.length)), t.slice(i + q.length, i + q.length + 60).replace(/\s+/g, ' ')));
    }) : [el('p', { class: 'fine' }, 'No notes match.')]));
    return;
  }
  const root = { dirs: new Map(), files: [] };
  const at = d => d.split('/').filter(Boolean).reduce((n, k) => { if (!n.dirs.has(k)) n.dirs.set(k, { dirs: new Map(), files: [] }); return n.dirs.get(k); }, root);
  for (const d of vault.dirs) at(d);
  for (const [p] of visible()) at(dirname(p)).files.push(p);
  const by = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  const draw = (node, pre) => [
    ...[...node.dirs].sort((a, b) => by(a[0], b[0])).map(([k, n]) => {
      const p = join(pre, k);
      const d = el('details', { open: !closed.has(p), ontoggle: () => d.open ? closed.delete(p) : closed.add(p) },
        el('summary', {}, el('span', {}, k), el('button', { class: 'add', title: `New note in ${k}`, 'aria-label': `New note in ${k}`, onclick: e => { e.preventDefault(); newNote(p); } }, icon('new'))),
        el('div', {}, draw(n, p)));
      return d;
    }),
    ...node.files.sort((a, b) => by(stem(a), stem(b))).map(p => el('button', { class: 'file', title: p, 'aria-current': screen === 'note' && p === path ? 'page' : null, onclick: () => open_(p) }, stem(p))),
  ];
  const kids = draw(root, '');
  box.replaceChildren(...(kids.length ? kids : [el('p', { class: 'fine' }, 'This folder has no notes yet.')]));
}

/** Where #tag (or a tag nested under it) first appears in a note, or -1. */
function tagAt(text, q) {
  const lines = text.split('\n');
  let at = 0;
  for (const line of lines) {
    const t = tagsIn(line).find(t => tagMatches(t, q));
    if (t) {
      const m = new RegExp(`(^|\\s)#${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}_/-])`, 'u').exec(line);
      if (m) return at + m.index + m[1].length;
    }
    at += line.length + 1;
  }
  return -1;
}
/** Every tag in the notes, with how many notes have it. */
function drawTags(box) {
  const count = new Map();
  for (const [p, r] of visible()) {
    if (isTemplate(p)) continue;
    for (const t of new Set([...r.meta.tags].map(t => t.toLowerCase()))) {
      const [name, n] = count.get(t) || [[...r.meta.tags].find(x => x.toLowerCase() === t), 0];
      count.set(t, [name, n + 1]);
    }
  }
  const rows = [...count.values()].sort((a, b) => a[0].localeCompare(b[0], undefined, { sensitivity: 'base' }));
  box.replaceChildren(...(rows.length ? rows.map(([name, n]) => el('button', { class: 'hit tagrow', onclick: () => searchTag(name) },
    el('span', { class: 'tag' }, `#${name}`), el('small', {}, `${n} ${n === 1 ? 'note' : 'notes'}`)))
    : [el('p', { class: 'fine' }, 'No tags yet. Type #something in any note.')]));
}
function searchTag(tag) {
  $('search').value = `#${tag}`;
  drawTree();
}

function drawAside() {
  const show = prefs.aside && screen === 'note';
  $('shell').classList.toggle('with-aside', show);
  if (!show) return;
  const text = view.state.doc.toString(), meta = vault.notes.get(path)?.meta;
  if (!meta) return;
  const bl = vault.backlinks(path);
  $('aside').replaceChildren(
    el('h2', {}, 'Outline'),
    ...(meta.headings.length ? meta.headings.map(h => el('button', { class: 'file', style: `padding-left:${h.level * 10}px`, onclick: () => jump({ line: h.line }) }, h.text)) : [el('p', { class: 'fine' }, 'No headings.')]),
    el('h2', {}, 'Linked from'),
    ...(bl.length ? bl.map(b => el('button', { class: 'hit', onclick: () => open_(b.path, { line: b.line }) }, stem(b.path), el('small', {}, b.text.slice(0, 120)))) : [el('p', { class: 'fine' }, 'No other notes link here.')]),
    el('p', { class: 'fine' }, `${(text.match(/\S+/g) || []).length} words`));
}

// --- editor hooks --------------------------------------------------------------------------
const hooks = {
  notify: m => toast(m),
  exists: t => !!(vault.resolve(t, path) || vault.resolve(t, path, vault.assets)),
  onLink: (t, kind) => follow(t, kind),
  noteNames: () => {
    const n = new Map();
    for (const [p] of visible()) n.set(stem(p), (n.get(stem(p)) || 0) + 1);
    return visible().map(([p]) => [n.get(stem(p)) > 1 ? p.replace(/\.md$/i, '') : stem(p), dirname(p)]);
  },
  tagNames: () => [...new Set(visible().flatMap(([, r]) => [...r.meta.tags]))].sort(),
  pickTemplate: () => pickTemplate(),
  async imageUrl(src) {
    let s = src; try { s = decodeURIComponent(src); } catch { /* keep */ }
    const p = vault.resolve(s, path, vault.assets);
    if (!p) return null;
    if (!urls.has(p)) urls.set(p, URL.createObjectURL(await typed(p)));
    return urls.get(p);
  },
  addImage: guard(async (file, v) => {
    const ext = (file.type.split('/')[1] || 'png').replace('svg+xml', 'svg').replace('jpeg', 'jpg');
    const n = new Date(), stamp = `${ymd(n)} ${[n.getHours(), n.getMinutes(), n.getSeconds()].map(x => String(x).padStart(2, '0')).join('')}`;
    const p = await vault.addAsset(file.name && file.name !== 'image.png' ? file.name.replace(/[\\/:*?"<>|[\]#^]/g, '-') : `Pasted ${stamp}.${ext}`, file);
    v.dispatch(v.state.replaceSelection(`![[${basename(p)}]]`));
  }),
  onChange(u) {
    if (u.view !== view) return;
    dirty = true; setStatus('Editing…');
    clearTimeout(timer); timer = setTimeout(() => flush().catch(() => {}), vault.kind === 'book' ? 250 : 700);
  },
};
const MIME = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', pdf: 'application/pdf' };
const typed = async p => new Blob([await (await vault.assets.get(p).getFile()).arrayBuffer()], { type: MIME[p.split('.').pop().toLowerCase()] || 'application/octet-stream' });

const follow = guard(async (target, kind) => {
  if (kind === 'tag') return searchTag(target);
  if (/^(https?|mailto):/i.test(target)) return void window.open(target, '_blank', 'noopener,noreferrer');
  if (/^www\./i.test(target)) return void window.open(`https://${target}`, '_blank', 'noopener,noreferrer');
  if (/^[a-z][a-z0-9+.-]+:/i.test(target)) return toast('For safety, only web and mail links can be opened.');
  if (kind === 'md') try { target = decodeURIComponent(target); } catch { /* keep */ }
  const [name, head] = target.split('#');
  const heading = head && (p => { const h = vault.notes.get(p).meta.headings.find(h => h.text.toLowerCase() === head.toLowerCase()); return h ? { line: h.line } : {}; });
  const p = name ? vault.resolve(name, path || '') : path;
  if (p) return open(p, heading ? heading(p) : {});
  const a = vault.resolve(name, path || '', vault.assets);
  if (a) {
    if (!MIME[a.split('.').pop().toLowerCase()]) return toast(`Open “${a}” from File Explorer; this app shows only notes, images and PDFs.`);
    if (!urls.has(a)) urls.set(a, URL.createObjectURL(await typed(a)));
    return void window.open(urls.get(a), '_blank', 'noopener');
  }
  const np = name.includes('/') ? `${name.replace(/\.md$/i, '')}.md` : join(dirname(path || '').replace(/^\..*/, ''), `${name.replace(/\.md$/i, '')}.md`);
  await vault.create(np, '');
  await open(np);
});

// --- notes ---------------------------------------------------------------------------------------
/** Finish a table cell that is still being typed in, so it becomes part of the note. */
const settleCell = () => { const a = document.activeElement; if (a?.matches('.md-table textarea')) a.blur(); };
/** Save pending edits. Rejects if they could not be saved, so callers never navigate away from unsaved text. */
function flush() {
  clearTimeout(timer);
  saving = saving.catch(() => {}).then(async () => {
    if (!dirty || !path) return;
    const p = path, text = view.state.doc.toString();
    dirty = false;
    try {
      await vault.write(p, text);
      if (!dirty) setStatus('Saved');
    } catch (e) {
      if (e instanceof Conflict) {
        // Both versions survive: ours as a copy, theirs in place.
        const n = new Date(), hm = `${ymd(n)} ${n.toTimeString().slice(0, 8).replaceAll(':', '')}`;
        const copy = join(dirname(p), `${stem(p)} (conflict ${hm}).md`);
        try { await vault.create(copy, text); }
        catch (e2) { dirty = true; setStatus('Not saved', true); fail(e2); throw e2; }
        loadDisk(p); setStatus('Saved');
        toast(`“${stem(p)}” was also changed outside this app. Your version is in “${stem(copy)}”.`, 'Show it', () => open(copy));
      } else { dirty = true; setStatus('Not saved', true); fail(e); throw e; }
    }
    drawTree(); drawAside();
  });
  return saving;
}
function loadDisk(p) {
  states.delete(p);
  if (p !== path) return;
  const pos = Math.min(view.state.selection.main.head, vault.notes.get(p).text.length), top = view.scrollDOM.scrollTop;
  view.setState(makeState(vault.notes.get(p).text, { hooks, source }));
  view.dispatch({ selection: { anchor: pos } });
  view.scrollDOM.scrollTop = top;
  dirty = false;
}
function jump({ line, pos, len = 0 }) {
  const d = view.state.doc;
  if (line != null) pos = d.line(Math.min(line + 1, d.lines)).from;
  if (pos == null) return;
  view.dispatch({ selection: { anchor: Math.min(pos, d.length), head: Math.min(pos + len, d.length) }, effects: EditorView.scrollIntoView(Math.min(pos, d.length), { y: 'start', yMargin: 80 }) });
  view.focus();
}
async function open(p, where = {}, { record = true } = {}) {
  if (screen === 'note' && p === path) return jump(where);
  settleCell();
  await flush();
  const rec = vault.notes.get(p);
  if (!rec) return toast(`“${p}” no longer exists.`);
  if (rec.unreadable) return toast(`“${basename(p)}” isn’t UTF-8 text, so it was left untouched.`);
  if (screen === 'note' && view) states.set(path, view.state);
  if (record && path && path !== p) { back.push(path); forward = []; }
  path = p; screen = 'note'; dirty = false;
  localStorage.setItem(`pocket-notes-last-${vault.kind}`, p);
  const old = states.get(p);
  const state = old && old.doc.toString() === rec.text && old.isSource === source ? old : makeState(rec.text, { hooks, source });
  state.isSource = source;
  const title = el('input', { class: 'title', value: stem(p), 'aria-label': 'Note title', onkeydown: e => {
    if (e.key === 'Enter') { e.preventDefault(); view.focus(); } else if (e.key === 'Escape') { title.value = stem(path); view.focus(); }
  }, onchange: () => renameTo(join(dirname(path), `${title.value.trim()}.md`)) });
  view?.destroy();
  const holder = el('div', { class: 'note' });
  $('body').replaceChildren(holder);
  view = new EditorView({ state, parent: holder });
  // The title lives inside the scroller so it moves with the text.
  view.scrollDOM.before(el('div', { class: 'head' }, dirname(p) && el('span', { class: 'crumb' }, dirname(p)), title));
  $('tools').hidden = false; $('more').hidden = false;
  setStatus('');
  document.title = `${stem(p)} – Pocket Notes`;
  drawTree(); drawAside();
  if (where.line != null || where.pos != null) jump(where); else if (!rec.text) view.focus();
}
const open_ = guard(open);
const travel = guard(async (from, to) => {
  while (from.length && !vault.notes.has(from.at(-1))) from.pop();
  if (!from.length) return;
  if (path) to.push(path);
  await open(from.pop(), {}, { record: false });
});

const newNote = guard(async (folder = screen === 'note' && !path.startsWith('.') ? dirname(path) : '') => {
  const name = await ask(folder ? `New note in ${folder}` : 'New note', '', 'Create');
  if (!name) return;
  const p = join(folder, `${name.replace(/\.md$/i, '')}.md`);
  await vault.create(p, '');
  await open(p);
});
const renameTo = guard(async to => {
  const from = path;
  if (to === from) return;
  try {
    await flush();
    const name = stem(to), bad = badPath(to);
    if (bad) throw new Error(bad);
    const clash = visible().some(([p]) => p !== from && stem(p).toLowerCase() === name.toLowerCase());
    const target = clash ? to.replace(/\.md$/i, '') : name;
    // Work out which links mean this note before it moves.
    const users = visible().filter(([p, r]) => r.meta.links.some(l => !l.rel && vault.resolve(l.target, p) === from))
      .map(([p, r]) => [p, retargetLinks(r.text, t => vault.resolve(t, p) === from, target)]).filter(([p, t]) => t !== vault.notes.get(p).text);
    await vault.rename(from, to);
    for (const l of [back, forward]) l.forEach((p, i) => { if (p === from) l[i] = to; });
    states.delete(from); path = null; view.destroy(); view = null; screen = '';
    await open(to, {}, { record: false });
    let n = 0;
    const skipped = [];
    for (const [p, text] of users) {
      const q = p === from ? to : p;
      try { await vault.write(q, text); n++; if (q === to) loadDisk(to); else states.delete(q); } catch { skipped.push(stem(q)); }
    }
    if (n) toast(`Updated links in ${n} ${n === 1 ? 'note' : 'notes'}.`);
    if (skipped.length) toast(`Links were not updated in: ${skipped.join(', ')}.`);
    drawTree(); drawAside();
  } catch (e) {
    const t = document.querySelector('.title');
    if (t && path) t.value = stem(path);
    throw e;
  }
});
function noteMenu() {
  const act = (label, detail, run) => ({ label, detail, run: guard(run) });
  const all = [
    act(source ? 'Show formatted text' : 'Show Markdown source', 'Ctrl+E', toggleSource),
    act('Move or rename', path, async () => { const to = await ask('Move or rename', path.replace(/\.md$/i, ''), 'Move'); if (to) await renameTo(`${to.replace(/\.md$/i, '')}.md`); }),
    act('Insert template', `from ${prefs.templates}`, pickTemplate),
    act('Delete note', 'Moves it to .trash in this folder', async () => {
      if (!await confirmBox(`Delete “${stem(path)}”?`, 'The file moves to the .trash folder inside your notes folder.', 'Delete note')) return;
      await flush();
      const p = path;
      await vault.trash(p);
      path = null; states.delete(p); showTasks();
    }),
  ];
  picker('Note actions', q => all.filter(a => a.label.toLowerCase().includes(q.toLowerCase())));
}
const toggleSource = guard(async () => {
  if (screen !== 'note') return;
  await flush();
  source = !source;
  const pos = view.state.selection.main;
  states.clear();
  view.setState(makeState(view.state.doc.toString(), { hooks, source }));
  view.dispatch({ selection: pos }); view.focus();
});
function pickTemplate() {
  const list = [...vault.notes].filter(([p]) => isTemplate(p));
  if (!list.length) return toast(`No templates yet. Add notes to a folder named “${prefs.templates}”.`);
  picker('Insert template', q => list.filter(([p]) => stem(p).toLowerCase().includes(q.toLowerCase())).map(([p, r]) => ({
    label: stem(p), detail: dirname(p), run: () => { view.dispatch(view.state.replaceSelection(fillTemplate(r.text, stem(path)))); view.focus(); },
  })));
}
const isTemplate = p => p.startsWith('.foam/templates/') || (prefs.templates && p.startsWith(`${prefs.templates}/`));
const dailyDir = () => prefs.daily || ['Daily', 'Daily Notes', 'daily', 'journals', 'journal', 'Journal'].find(d => vault.dirs.has(d)) || 'Daily';
const openDaily = guard(async () => {
  const day = ymd(new Date()), p = join(dailyDir(), `${day}.md`);
  if (!vault.notes.has(p)) {
    const tpl = [...vault.notes].find(([q]) => isTemplate(q) && /^daily(-note)?$/i.test(stem(q)));
    await vault.create(p, tpl ? fillTemplate(tpl[1].text, day) : '');
  }
  await open(p);
});
function quickOpen() {
  const seen = [...new Set([...back].reverse())];
  picker('Open or create a note', q => {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const rank = p => { const s = stem(p).toLowerCase(), l = q.toLowerCase(); return s === l ? 0 : s.startsWith(l) ? 1 : s.includes(l) ? 2 : 3; };
    const hits = visible().map(([p]) => p).filter(p => words.every(w => p.toLowerCase().includes(w)))
      .sort((a, b) => q ? rank(a) - rank(b) || a.localeCompare(b) : (seen.indexOf(a) + 1 || 1e6) - (seen.indexOf(b) + 1 || 1e6) || a.localeCompare(b));
    const out = hits.slice(0, 50).map(p => ({ label: stem(p), detail: dirname(p), run: () => open_(p) }));
    if (q && !hits.some(p => stem(p).toLowerCase() === q.toLowerCase())) out.push({ label: `Create “${q}”`, detail: 'New note', run: guard(async () => { const p = `${q}.md`; await vault.create(p, ''); await open(p); }) });
    return out;
  });
}

// --- tasks -------------------------------------------------------------------------------------------
const allTasks = () => visible().filter(([p]) => !isTemplate(p)).flatMap(([p, r]) => r.meta.tasks.filter(t => !t.isDone && !t.isCancelled).map(t => ({ ...t, path: p })));
/** Edit one task line in its file. Refuses rather than touching the wrong line. */
const editTask = guard(async (task, fn) => {
  const lines = vault.notes.get(task.path)?.text.split('\n');
  if (!lines || lines[task.line] !== task.raw) { drawTasks(); return toast('That task has changed. The list is now up to date; try again.'); }
  const next = fn(task.raw);
  if (!next) return;
  lines.splice(task.line, 1, ...next);
  try { await vault.write(task.path, lines.join('\n')); }
  catch (e) { if (!(e instanceof Conflict)) throw e; toast('That note was changed outside this app. The list is now up to date; try again.'); }
  states.delete(task.path);
  drawTasks(); drawTree();
});
function showTasks() {
  if (screen === 'note' && view) { states.set(path, view.state); }
  view?.destroy(); view = null; screen = 'tasks';
  if (path) { back.push(path); path = null; }
  $('tools').hidden = true; $('more').hidden = true;
  setStatus(''); document.title = 'Tasks – Pocket Notes';
  const text = el('input', { placeholder: 'Add a task', 'aria-label': 'New task', required: true }), date = el('input', { type: 'date', 'aria-label': 'Due date' });
  const add = guard(async e => {
    e.preventDefault();
    const s = text.value.trim();
    if (!s) return;
    const line = setDue(`- [ ] ${s}`, date.value || null), rec = vault.notes.get(prefs.inbox);
    if (rec) await vault.write(prefs.inbox, `${rec.text}${rec.text && !rec.text.endsWith('\n') ? '\n' : ''}${line}\n`);
    else await vault.create(prefs.inbox, `${line}\n`);
    states.delete(prefs.inbox);
    text.value = ''; text.focus(); drawTasks(); drawTree();
  });
  $('body').replaceChildren(el('div', { class: 'tasks' }, el('h1', {}, 'Tasks'),
    el('form', { class: 'addtask', onsubmit: add }, text, date, el('button', { class: 'primary', title: `Saved in ${prefs.inbox}` }, 'Add')),
    el('input', { id: 'tfilter', type: 'search', placeholder: 'Filter by text, #tag or note', 'aria-label': 'Filter tasks', oninput: () => drawTasks() }),
    el('div', { id: 'tlist' })));
  drawTasks(); drawTree(); drawAside();
}
function drawTasks() {
  const list = $('tlist');
  if (!list) return;
  const today = ymd(new Date()), week = addDays(today, 7), q = $('tfilter').value.trim().toLowerCase();
  const groups = [['Overdue', t => t.due < today], ['Today', t => t.due === today], ['Next 7 days', t => t.due <= week], ['Later', t => t.due], ['No date', () => true]].map(([n, f]) => ({ n, f, items: [] }));
  const tasks = allTasks().filter(t => isTagQuery(q) ? tagsIn(t.text).some(x => tagMatches(x, q)) : `${t.text} ${t.path}`.toLowerCase().includes(q));
  for (const t of tasks) groups.find(g => g.n === 'No date' ? true : t.due && g.f(t)).items.push(t);
  const fmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
  const row = t => {
    const d = el('input', { type: 'date', value: t.due || '', 'aria-label': 'Due date', tabindex: '-1', onchange: () => editTask(t, raw => [setDue(raw, d.value || null)]) });
    return el('li', { class: `p${t.priority}` },
      el('input', { type: 'checkbox', class: 'md-check', 'aria-label': `Complete: ${t.text}`, onclick: e => {
        e.preventDefault();
        editTask(t, raw => { const r = toggleTask(raw, ymd(new Date())); if (r.unsupportedRecur) toast(`No next task was created: “${r.unsupportedRecur}” isn’t a repeat rule this app knows.`); return r.lines; });
      } }),
      el('div', { class: 'what' }, el('span', {}, renderInline(t.text, (x, k) => { if (k === 'tag') { $('tfilter').value = `#${x}`; drawTasks(); } else { path = null; follow(x, k); } })),
        el('button', { class: 'from', onclick: () => open_(t.path, { line: t.line }) }, stem(t.path)),
        t.recur && el('span', { class: 'fine' }, `Repeats ${t.recur}`), t.priority < 3 && el('span', { class: 'fine' }, ['Highest', 'High', 'Medium'][t.priority] + ' priority')),
      el('label', { class: `due${t.due && t.due < today ? ' late' : ''}`, title: 'Change due date', onclick: e => { e.preventDefault(); d.showPicker(); } }, t.due ? fmt.format(parseYmd(t.due)) : 'Set date', d));
  };
  const some = groups.filter(g => g.items.length);
  list.replaceChildren(...(some.length ? some.map(g => el('section', { class: g.n === 'Overdue' ? 'overdue' : '' }, el('h2', {}, g.n, el('span', {}, g.items.length)),
    el('ul', {}, g.items.sort((a, b) => (a.due || '').localeCompare(b.due || '') || a.priority - b.priority || a.path.localeCompare(b.path) || a.line - b.line).map(row)))) :
    [el('p', { class: 'fine' }, q ? 'No open tasks match.' : 'No open tasks. Add one above, or write “- [ ] something” in any note.')]));
}

// --- settings ---------------------------------------------------------------------------------------------
function settings() {
  const f = (label, key, ph, hint) => el('label', {}, label, el('input', { name: key, value: prefs[key], placeholder: ph }), hint && el('small', {}, hint));
  dialog(d => el('form', { class: 'settings', onsubmit: e => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    const clean = s => s.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    const inbox = clean(v.inbox).replace(/(\.md)?$/i, '.md');
    if (badPath(inbox) || (clean(v.daily) && badPath(clean(v.daily)))) return toast('Use folder and file names that Windows allows.');
    Object.assign(prefs, { theme: v.theme, daily: clean(v.daily), templates: clean(v.templates), inbox });
    savePrefs(); applyTheme(); d.close(); drawTree(); if (screen === 'tasks') drawTasks();
  } },
  el('h2', {}, 'Settings'),
  el('label', {}, 'Theme', (() => { const s = el('select', { name: 'theme' }, ['auto', 'light', 'dark'].map(v => el('option', { value: v }, { auto: 'Match system', light: 'Light', dark: 'Dark' }[v]))); s.value = prefs.theme; return s; })()),
  f('Daily notes folder', 'daily', dailyDir()), f('Templates folder', 'templates', 'Templates', 'Foam’s .foam/templates folder is also read. A template named “Daily” fills new daily notes.'), f('New tasks go to', 'inbox', 'Inbox.md'),
  el('p', { class: 'fine' }, `Version ${VERSION}. To check for changes, compare this file’s SHA-256 hash with the one you recorded.`),
  el('div', { class: 'row' }, el('button', { type: 'button', onclick: () => d.close() }, 'Cancel'), el('button', { class: 'primary' }, 'Save settings'))));
}

// --- global events --------------------------------------------------------------------------------------------
const rescan = guard(async () => {
  if (!vault || screen === 'welcome') return;
  const changed = await vault.scan();
  for (const p of changed) if (p !== path) states.delete(p);
  if (path && !dirty) {
    if (!vault.notes.has(path)) { const p = path; path = null; showTasks(); toast(`“${stem(p)}” was removed from the folder.`); }
    else if (vault.notes.get(path).text !== view.state.doc.toString()) loadDisk(path);
  }
  drawTree(); if (screen === 'tasks') drawTasks(); else drawAside();
});
addEventListener('focus', () => { if (!document.querySelector('dialog')) rescan(); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { settleCell(); flush().catch(() => {}); } });
addEventListener('beforeunload', e => {
  settleCell();
  const atRisk = vault?.kind === 'book' && (book.pending.size || (!book.db && book.unsavedToFile));
  if (dirty || atRisk) { flush().catch(() => {}); e.preventDefault(); } });
addEventListener('keydown', e => {
  if (!vault || screen === 'welcome' || document.querySelector('dialog')) return;
  const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
  const go = fn => { e.preventDefault(); e.stopPropagation(); settleCell(); fn(); };
  if (mod && !e.shiftKey && (k === 'p' || k === 'o')) go(quickOpen);
  else if (mod && e.shiftKey && k === 'f') go(() => $('search').select());
  else if (mod && k === 's') go(() => vault.kind === 'book' ? saveFile() : flush().catch(() => {}));
  else if (mod && k === 'e') go(toggleSource);
  else if (e.altKey && e.code === 'KeyN') go(() => newNote());
  else if (e.altKey && e.code === 'KeyD') go(openDaily);
  else if (e.altKey && e.code === 'KeyT') go(() => flush().then(showTasks, () => {}));
  else if (e.altKey && k === 'arrowleft') go(() => travel(back, forward));
  else if (e.altKey && k === 'arrowright') go(() => travel(forward, back));
}, true);

document.body.append(el('div', { id: 'toasts' }));
applyTheme();
(async () => {
  storage = await book.loadDb();
  const handle = await idb('readonly', s => s.get('vault')).catch(() => null);
  const can = 'showDirectoryPicker' in window;
  // A file with notes inside opens straight away, like TiddlyWiki.
  if (embedded()?.files || (localStorage.getItem('pocket-notes-mode') !== 'folder' && book.stored?.meta)) return openBook();
  welcome(can ? handle : null);
})();
