// Everything that touches the disk. Uses only the folder the user picked.
import { analyze, badPath } from './markdown.js';

export class Conflict extends Error {}
const isNote = n => /\.(md|markdown)$/i.test(n);
const SKIP = new Set(['node_modules', '$RECYCLE.BIN']);
export const dirname = p => p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
export const basename = p => p.slice(p.lastIndexOf('/') + 1);
export const stem = p => basename(p).replace(/\.(md|markdown)$/i, '');
export const join = (...a) => a.filter(Boolean).join('/');

function decode(buf) {
  let s;
  try { s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); }
  catch { return null; } // not UTF-8: never risk rewriting it
  const bom = s.startsWith('\uFEFF');
  if (bom) s = s.slice(1);
  const crlf = (s.match(/\r\n/g) || []).length, nl = (s.match(/\n/g) || []).length;
  const loneCr = /\r(?!\n)/.test(s);
  // Normalise only when it can be undone exactly. Mixed endings are kept as they are.
  const eol = crlf && crlf === nl && !loneCr ? '\r\n' : '\n';
  if (eol === '\r\n') s = s.replaceAll('\r\n', '\n');
  return { text: s, bom, eol };
}
const encode = (text, { bom, eol }) => (bom ? '\uFEFF' : '') + (eol === '\r\n' ? text.replaceAll('\n', '\r\n') : text);

export class Vault {
  constructor(root) {
    this.root = root;
    this.notes = new Map();   // path -> { handle, mtime, size, text, bom, eol, meta }
    this.assets = new Map();  // path -> handle
    this.dirs = new Set();
    this.queue = Promise.resolve();
    this.lookups = new Map(); // note or asset map -> lower-case file name -> paths
  }
  /** One disk operation at a time, so a rescan can't interleave with a save. */
  lock(fn) {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async load(handle) {
    const f = await handle.getFile();
    const d = decode(await f.arrayBuffer());
    const rec = { handle, mtime: f.lastModified, size: f.size, ...(d || { text: '', unreadable: true, eol: '\n' }) };
    rec.meta = analyze(rec.text);
    return rec;
  }

  scan(onProgress) {
    return this.lock(async () => {
      const notes = new Map(), assets = new Map(), dirs = new Set(), changed = [];
      const walk = async (dir, path) => {
        for await (const [name, h] of dir.entries()) {
          const p = join(path, name);
          if (h.kind === 'directory') {
            const foam = p === '.foam' || p === '.foam/templates';
            if ((name.startsWith('.') && !foam) || SKIP.has(name) || (path === '.foam' && !foam)) continue;
            if (!foam) dirs.add(p);
            await walk(h, p);
          } else if (isNote(name)) {
            const old = this.notes.get(p);
            let rec = old;
            try {
              const f = old && await h.getFile();
              if (!old || f.lastModified !== old.mtime || f.size !== old.size) {
                rec = await this.load(h);
                if (old && rec.text !== old.text) changed.push(p);
              }
            } catch (e) { if (e.name === 'NotFoundError') continue; throw e; }
            notes.set(p, rec);
            onProgress?.(notes.size);
          } else if (!name.startsWith('.')) assets.set(p, h);
        }
      };
      await walk(this.root, '');
      Object.assign(this, { notes, assets, dirs });
      this.lookups.clear();
      return changed;
    });
  }

  async dir(path, create = false) {
    let d = this.root, at = '';
    for (const part of path.split('/').filter(Boolean)) {
      d = await d.getDirectoryHandle(part, { create });
      at = join(at, part);
      if (create && !at.startsWith('.')) this.dirs.add(at);
    }
    return d;
  }
  async exists(path) {
    try {
      const d = await this.dir(dirname(path));
      await d.getFileHandle(basename(path));
      return true;
    } catch (e) {
      if (e.name === 'NotFoundError') return false;
      if (e.name === 'TypeMismatchError') return true;
      throw e;
    }
  }
  /** createWritable writes to a temporary file and swaps it in on close. */
  async put(handle, data) {
    const w = await handle.createWritable();
    try { await w.write(data); await w.close(); }
    catch (e) { await w.abort().catch(() => {}); throw e; }
  }

  /** Save a known note. Throws Conflict if the file changed on disk since we read it. */
  write(path, text) {
    return this.lock(async () => {
      const rec = this.notes.get(path);
      if (!rec) return this._create(path, text);
      if (rec.unreadable) throw new Error('This file is not UTF-8 text.');
      let disk;
      try { disk = await rec.handle.getFile(); }
      catch (e) {
        if (e.name !== 'NotFoundError') throw e;
        this.notes.delete(path);
        return this._create(path, text);
      }
      if (disk.lastModified !== rec.mtime || disk.size !== rec.size) {
        const now = await this.load(rec.handle);
        const same = now.text === rec.text && now.eol === rec.eol && now.bom === rec.bom;
        this.notes.set(path, now);
        if (!same && now.text !== text) throw new Conflict(path);
      }
      const cur = this.notes.get(path);
      if (cur.text === text) return cur;
      await this.put(cur.handle, encode(text, cur));
      const f = await cur.handle.getFile();
      Object.assign(cur, { text, mtime: f.lastModified, size: f.size, meta: analyze(text) });
      return cur;
    });
  }

  async _create(path, text) {
    const bad = badPath(path);
    if (bad) throw new Error(bad);
    if (await this.exists(path)) throw new Error(`“${path}” already exists.`);
    const d = await this.dir(dirname(path), true);
    const h = await d.getFileHandle(basename(path), { create: true });
    await this.put(h, text);
    const rec = await this.load(h);
    this.notes.set(path, rec);
    this.lookups.clear();
    return rec;
  }
  create(path, text = '') { return this.lock(() => this._create(path, text)); }
  mkdir(path) {
    const bad = badPath(path);
    if (bad) return Promise.reject(new Error(bad));
    return this.lock(() => this.dir(path, true));
  }

  async copyTo(bytes, path) {
    const d = await this.dir(dirname(path), true);
    const h = await d.getFileHandle(basename(path), { create: true });
    await this.put(h, bytes);
    if ((await h.getFile()).size !== bytes.byteLength) throw new Error('Copy could not be verified; the original is untouched.');
    return h;
  }
  rename(from, to) {
    return this.lock(async () => {
      const bad = badPath(to);
      if (bad) throw new Error(bad);
      const rec = this.notes.get(from);
      const bytes = await (await rec.handle.getFile()).arrayBuffer();
      const src = await this.dir(dirname(from));
      let h;
      if (from.toLowerCase() === to.toLowerCase()) {
        // Same file on Windows, so go through a safety copy.
        const tmp = `${from}.renaming`;
        await this.copyTo(bytes, tmp);
        await src.removeEntry(basename(from));
        h = await this.copyTo(bytes, to);
        await src.removeEntry(basename(tmp));
      } else {
        if (await this.exists(to)) throw new Error(`“${to}” already exists.`);
        h = await this.copyTo(bytes, to);
        await src.removeEntry(basename(from));
      }
      this.notes.delete(from);
      this.notes.set(to, await this.load(h));
      this.lookups.clear();
    });
  }
  /** Deleted notes go to .trash inside the vault, like Obsidian's vault trash. */
  trash(path) {
    return this.lock(async () => {
      const rec = this.notes.get(path);
      const bytes = await (await rec.handle.getFile()).arrayBuffer();
      let to = `.trash/${basename(path)}`;
      for (let i = 2; await this.exists(to); i++) to = `.trash/${stem(path)} ${i}.md`;
      await this.copyTo(bytes, to);
      await (await this.dir(dirname(path))).removeEntry(basename(path));
      this.notes.delete(path);
      this.lookups.clear();
    });
  }
  addAsset(name, blob) {
    return this.lock(async () => {
      const dot = name.lastIndexOf('.');
      let path = `attachments/${name}`;
      for (let i = 2; await this.exists(path); i++) path = `attachments/${name.slice(0, dot)} ${i}${name.slice(dot)}`;
      this.assets.set(path, await this.copyTo(await blob.arrayBuffer(), path));
      this.lookups.clear();
      return path;
    });
  }

  /** Resolve a link target the way Obsidian does: path first, then file name. */
  resolve(target, from = '', map = this.notes) {
    const t = target.replace(/\\/g, '/').replace(/^\//, '');
    const cands = [];
    const rel = [];
    for (const part of join(dirname(from), t).split('/')) {
      if (part === '..') rel.pop(); else if (part !== '.') rel.push(part);
    }
    for (const c of [rel.join('/'), t]) cands.push(c, `${c}.md`);
    for (const c of cands) if (map.has(c)) return c;
    const low = t.toLowerCase();
    const hits = (this.byName(map).get(basename(low)) || []).filter(p => {
      const q = p.toLowerCase(), noExt = q.replace(/\.(md|markdown)$/, '');
      return [q, noExt].some(x => x === low || x.endsWith('/' + low));
    });
    return hits.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b))[0] || null;
  }
  byName(map) {
    let m = this.lookups.get(map);
    if (!m) {
      m = new Map();
      for (const p of map.keys()) for (const k of new Set([basename(p).toLowerCase(), stem(p).toLowerCase()])) {
        if (m.has(k)) m.get(k).push(p); else m.set(k, [p]);
      }
      this.lookups.set(map, m);
    }
    return m;
  }
  backlinks(path) {
    const out = [];
    for (const [p, r] of this.notes) {
      if (p === path || p.startsWith('.')) continue;
      const l = r.meta.links.find(l => this.resolve(l.target, p) === path);
      if (l) out.push({ path: p, line: l.line, text: r.text.split('\n')[l.line].trim() });
    }
    return out;
  }
}
