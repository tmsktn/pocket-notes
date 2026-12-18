// "Browser notebook": notes kept in this browser's own storage (IndexedDB), with
// TiddlyWiki-style saving into a copy of this HTML file. Needs no folder access.
//
// MemDir/MemFile implement the parts of the File System Access API that vault.js
// uses, so the rest of the app can't tell a notebook from a real folder.

const notFound = () => new DOMException('Not found', 'NotFoundError');
const mismatch = () => new DOMException('Wrong kind', 'TypeMismatchError');
const join = (a, b) => (a ? `${a}/${b}` : b);

export class MemStore {
  constructor() {
    this.files = new Map(); // path -> { data: Uint8Array, mtime }
    this.dirs = new Set();
    this.onChange = () => {};
  }
  put(path, data) {
    const old = this.files.get(path);
    this.files.set(path, { data, mtime: Math.max(Date.now(), (old?.mtime || 0) + 1) });
    this.onChange(path);
  }
  remove(path) {
    if (this.files.delete(path)) return this.onChange(path);
    if (!this.dirs.has(path)) throw notFound();
    for (const p of [...this.files.keys()]) if (p.startsWith(`${path}/`)) { this.files.delete(p); this.onChange(p); }
    for (const d of [...this.dirs]) if (d === path || d.startsWith(`${path}/`)) this.dirs.delete(d);
    this.onChange(null);
  }
  addDir(path) {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) this.dirs.add(parts.slice(0, i).join('/'));
    this.onChange(null);
  }
  root() { return new MemDir(this, ''); }
}

class MemFile {
  constructor(store, path) { this.store = store; this.path = path; this.kind = 'file'; this.name = path.split('/').pop(); }
  async getFile() {
    const f = this.store.files.get(this.path);
    if (!f) throw notFound();
    return new File([f.data], this.name, { lastModified: f.mtime });
  }
  async createWritable() {
    if (!this.store.files.has(this.path)) throw notFound();
    const parts = [];
    return {
      write: async d => { parts.push(d); },
      close: async () => this.store.put(this.path, new Uint8Array(await new Blob(parts).arrayBuffer())),
      abort: async () => {},
    };
  }
}

class MemDir {
  constructor(store, path) { this.store = store; this.path = path; this.kind = 'directory'; this.name = path.split('/').pop() || 'Notes'; }
  async *entries() {
    const pre = this.path ? `${this.path}/` : '', seen = new Set();
    for (const p of [...this.store.dirs, ...this.store.files.keys()]) {
      if (!p.startsWith(pre)) continue;
      const name = p.slice(pre.length).split('/')[0];
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const full = pre + name;
      yield [name, this.store.files.has(full) ? new MemFile(this.store, full) : new MemDir(this.store, full)];
    }
  }
  async getDirectoryHandle(name, { create } = {}) {
    const p = join(this.path, name);
    if (this.store.files.has(p)) throw mismatch();
    if (!this.store.dirs.has(p)) { if (!create) throw notFound(); this.store.addDir(p); }
    return new MemDir(this.store, p);
  }
  async getFileHandle(name, { create } = {}) {
    const p = join(this.path, name);
    if (this.store.dirs.has(p)) throw mismatch();
    if (!this.store.files.has(p)) { if (!create) throw notFound(); this.store.put(p, new Uint8Array()); }
    return new MemFile(this.store, p);
  }
  async removeEntry(name) { this.store.remove(join(this.path, name)); }
  async queryPermission() { return 'granted'; }
  async requestPermission() { return 'granted'; }
}

// --- persistence in IndexedDB -----------------------------------------------------
// Each file is its own record, so a save writes only what changed.
const DB = 'pocket-notes-book';
function openDb() {
  return new Promise((res, rej) => {
    const o = indexedDB.open(DB, 1);
    o.onupgradeneeded = () => { o.result.createObjectStore('files'); o.result.createObjectStore('meta'); };
    o.onsuccess = () => res(o.result);
    o.onerror = () => rej(o.error);
    o.onblocked = () => rej(new Error('Notebook storage is busy in another tab.'));
  });
}
const done = tx => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = tx.onabort = () => rej(tx.error || new Error('Storage write failed')); });

export class Book {
  constructor() {
    this.store = new MemStore();
    this.meta = { changedAt: 0, savedToFileAt: 0 };
    this.db = null;
    this.pending = new Set();
    this.writing = Promise.resolve();
    this.onState = () => {};
  }
  get unsavedToFile() { return this.meta.changedAt > this.meta.savedToFileAt; }

  /** Read what this browser has stored. Returns false if browser storage is unavailable. */
  async loadDb() {
    try { this.db = await openDb(); } catch { return false; }
    const tx = this.db.transaction(['files', 'meta'], 'readonly');
    const [keys, vals, meta, dirs] = await Promise.all([
      req(tx.objectStore('files').getAllKeys()), req(tx.objectStore('files').getAll()),
      req(tx.objectStore('meta').get('meta')), req(tx.objectStore('meta').get('dirs'))]);
    this.stored = { files: keys.map((k, i) => [k, vals[i]]), dirs: dirs || [], meta: meta || null };
    return true;
  }
  useStored() {
    for (const [k, v] of this.stored.files) this.store.files.set(k, v);
    for (const d of this.stored.dirs) this.store.dirs.add(d);
    Object.assign(this.meta, this.stored.meta);
  }
  /** Replace everything with the notes embedded in an HTML file. */
  async useEmbedded(emb) {
    this.store.files.clear(); this.store.dirs.clear();
    for (const d of emb.dirs || []) this.store.dirs.add(d);
    for (const f of emb.files) this.store.files.set(f.p, { data: f.t != null ? new TextEncoder().encode(f.t) : b64decode(f.b), mtime: f.m || emb.savedAt });
    this.meta = { changedAt: emb.savedAt, savedToFileAt: emb.savedAt };
    if (this.db) {
      const tx = this.db.transaction(['files', 'meta'], 'readwrite');
      tx.objectStore('files').clear();
      for (const [k, v] of this.store.files) tx.objectStore('files').put(v, k);
      tx.objectStore('meta').put(this.meta, 'meta');
      tx.objectStore('meta').put([...this.store.dirs], 'dirs');
      await done(tx);
    }
  }
  watch() {
    this.store.onChange = path => {
      this.meta.changedAt = Date.now();
      if (path) this.pending.add(path);
      this.persist();
    };
  }
  /** Write changed files to IndexedDB. Resolves once they are stored. */
  persist() {
    this.writing = this.writing.catch(() => {}).then(async () => {
      if (!this.db) return this.onState();
      const paths = [...this.pending];
      this.pending.clear();
      const tx = this.db.transaction(['files', 'meta'], 'readwrite');
      for (const p of paths) {
        const f = this.store.files.get(p);
        if (f) tx.objectStore('files').put(f, p); else tx.objectStore('files').delete(p);
      }
      tx.objectStore('meta').put(this.meta, 'meta');
      tx.objectStore('meta').put([...this.store.dirs], 'dirs');
      try { await done(tx); } catch (e) { paths.forEach(p => this.pending.add(p)); this.onState(e); throw e; }
      this.onState();
    });
    return this.writing;
  }

  /** The notes as JSON for embedding. Text stays readable; anything else is base64. */
  snapshot(savedAt) {
    const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const files = [...this.store.files].filter(([p]) => !p.startsWith('.trash/')).sort().map(([p, f]) => {
      if (/\.(md|markdown|txt)$/i.test(p)) try { return { p, m: f.mtime, t: utf8.decode(f.data) }; } catch { /* not text */ }
      return { p, m: f.mtime, b: b64encode(f.data) };
    });
    return { format: 1, savedAt, dirs: [...this.store.dirs].filter(d => !d.startsWith('.trash')).sort(), files };
  }
  /** A copy of this very page with the notes inside it. */
  toHtml(savedAt) {
    const json = JSON.stringify(this.snapshot(savedAt)).replace(/</g, '\\u003c');
    // TEMPLATE is the page source with the CSS in place; the script and the policy that
    // pins it are copied from the running page, so the code stays byte-for-byte the same.
    const template = new TextDecoder().decode(Uint8Array.from(atob(TEMPLATE_B64), c => c.charCodeAt(0)));
    return template
      .replace('{{CSP}}', () => document.querySelector('meta[http-equiv]').content)
      .replace('{{DATA}}', () => json)
      .replace('{{JS}}', () => document.getElementById('app-js').textContent);
  }
  async markSavedToFile(savedAt) {
    this.meta.savedToFileAt = savedAt;
    if (this.meta.changedAt < savedAt) this.meta.changedAt = savedAt;
    await this.persist();
  }
}

const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
function b64encode(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const b64decode = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

/** Notes embedded in this page by an earlier save, or null. */
export function embedded() {
  try { return JSON.parse(document.getElementById('notes-data').textContent); } catch { return null; }
}

/**
 * Which copy to open when both this file and the browser hold notes.
 * Every saved file carries the time it was saved; the browser remembers when it last
 * saved one. A file no newer than that is one of ours, already included.
 */
export function choose(emb, stored) {
  if (!emb?.files) return stored?.meta ? 'stored' : 'new';
  if (!stored?.meta) return 'file';
  const m = stored.meta;
  if (emb.savedAt <= m.savedToFileAt) return 'stored';
  return m.changedAt > m.savedToFileAt ? 'ask' : 'file';
}
