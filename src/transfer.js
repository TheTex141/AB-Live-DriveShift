// Transfer engine. Never deletes, edits or overwrites anything in either Drive: it only adds copies.
// Fast path: give the receiving account temporary view access to the item, then let Google copy it server-side.
// Fallback: pass the bytes through this computer. Temporary access is always removed afterwards.
'use strict';
const { FOLDER, SHORTCUT, sleep } = require('./google');

const OFFICE = {
  'application/vnd.google-apps.document': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.google-apps.spreadsheet': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.google-apps.presentation': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};
const isNative = m => m.startsWith('application/vnd.google-apps.');
const SMALL = 20 * 1024 * 1024;
const FATAL = { storageQuotaExceeded: 'The receiving Drive is full. Free up space, then run it again and it will carry on from here.' };

async function pool(items, n, fn) {
  let i = 0, err = null;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length && !err) { const it = items[i++]; try { await fn(it); } catch (e) { err = err || e; } }
  }));
  if (err) throw err;
}

// Reads the whole tree first, so we know the totals before touching anything.
async function scan(src, items, onCount) {
  const roots = items.map(f => ({ f, path: f.name, kids: [] }));
  const sum = { files: 0, folders: 0, bytes: 0, google: 0, shortcuts: 0 };
  let level = roots;
  while (level.length) {
    const next = [];
    for (const n of level) {
      if (n.f.mimeType === FOLDER) sum.folders++;
      else if (n.f.mimeType === SHORTCUT) sum.shortcuts++;
      else { sum.files++; sum.bytes += +n.f.size || 0; if (isNative(n.f.mimeType)) sum.google++; }
    }
    onCount && onCount(sum);
    await pool(level.filter(n => n.f.mimeType === FOLDER), 8, async n => {
      for (const f of await src.children(n.f.id)) { const k = { f, path: n.path + '/' + f.name, kids: [] }; n.kids.push(k); next.push(k); }
    });
    level = next;
  }
  return { roots, sum };
}

class Job {
  // ledger: { add(entry), remove(entry) } persists temporary shares so they can be removed after a crash
  constructor({ src, dst, tree, destId, ledger, emit, shareDelays, limitWait }) {
    Object.assign(this, { src, dst, tree, destId, ledger, emit });
    this.ctl = new AbortController();
    this.src = src.with(this.ctl.signal); this.dst = dst.with(this.ctl.signal);
    this.cleanSrc = src;
    this.shareDelays = shareDelays || [2000, 4000, 8000, 15000, 30000];
    this.limitWait = limitWait || 30 * 60e3;
    this.map = new Map(); this.results = []; this.active = new Map();
    this.s = { total: tree.sum.files + tree.sum.shortcuts, totalBytes: tree.sum.bytes, done: 0, skipped: 0, converted: 0, failed: 0, bytes: 0, state: 'running', note: '' };
  }
  stop() { if (this.s.state === 'running' || this.s.state === 'waiting') { this.s.state = 'stopping'; this.tick(); this.ctl.abort(); } }
  resumeNow() { if (this.wake) this.wake(); }
  tick() { this.emit('progress', { ...this.s, active: [...this.active.values()] }); }
  log(level, msg) { this.emit('log', { level, msg }); }
  record(n, status, detail, bytes = 0) {
    this.results.push({ path: n.path, status, detail: detail || '', id: n.f.id });
    this.s[status]++; this.s.bytes += bytes;
    if (status === 'failed') this.log('err', `${n.path}: ${detail}`);
    if (status === 'converted') this.log('warn', `${n.path}: ${detail}`);
    this.tick();
  }

  async run() {
    const shares = [];
    this.tick();
    try {
      const tasks = [], shortcuts = [];
      const me = (await this.dst.about()).email;
      const index = await this.index(this.destId);
      for (const root of this.tree.roots) await this.plan(root, this.destId, index, tasks, shortcuts, root);
      // Share each selected item once (only if it has work left), then copy what's under it.
      const byRoot = new Map();
      for (const t of tasks) { if (!byRoot.has(t.root)) byRoot.set(t.root, []); byRoot.get(t.root).push(t); }
      for (const [root, list] of byRoot) {
        const mode = await this.openAccess(root, me, shares);
        await pool(list, 4, t => this.one(t, mode));
        await this.closeShares(shares);
      }
      for (const t of shortcuts) await this.shortcut(t);
      this.s.state = 'done';
    } catch (e) {
      if (e.reason === 'aborted') { this.s.state = 'stopped'; this.s.note = 'Stopped. Run the same transfer again to carry on.'; }
      else { this.s.state = 'error'; this.s.note = FATAL[e.reason] || e.message; this.log('err', this.s.note); }
    } finally {
      await this.closeShares(shares);
      this.active.clear(); this.tick();
    }
    return { summary: this.s, results: this.results };
  }

  async index(id) {
    const bySrc = new Map(), byName = new Map();
    for (const f of await this.dst.children(id)) {
      const s = f.appProperties && f.appProperties.abSrc;
      if (s) bySrc.set(s, f);
      else { if (!byName.has(f.name)) byName.set(f.name, []); byName.get(f.name).push(f); }
    }
    return { bySrc, byName };
  }
  meta(f, parent) {
    const b = { name: f.name, parents: [parent], appProperties: { abSrc: f.id, abMod: f.modifiedTime || '' } };
    if (f.description) b.description = f.description;
    if (f.starred && f.ownedByMe !== false) b.starred = true;
    return b;
  }

  // Creates/merges folders and works out which files still need copying.
  async plan(n, parent, index, tasks, shortcuts, root) {
    if (this.ctl.signal.aborted) await sleep(0, this.ctl.signal);
    const { f } = n;
    if (f.mimeType === FOLDER) {
      let d = index && index.bySrc.get(f.id), fresh = false;
      if (d && d.mimeType !== FOLDER) d = null;
      if (!d && index) { // same-named folder already there: merge into it, once
        const l = index.byName.get(f.name) || [], i = l.findIndex(x => x.mimeType === FOLDER);
        if (i >= 0) d = l.splice(i, 1)[0];
      }
      if (!d) { d = await this.dst.create({ ...this.meta(f, parent), mimeType: FOLDER }); fresh = true; }
      this.map.set(f.id, d.id);
      const idx = fresh || !n.kids.length ? null : await this.index(d.id);
      for (const k of n.kids) await this.plan(k, d.id, idx, tasks, shortcuts, root);
      return;
    }
    const prev = index && index.bySrc.get(f.id);
    if (prev && prev.appProperties.abMod === (f.modifiedTime || '') && (!f.md5Checksum || prev.md5Checksum === f.md5Checksum)) {
      this.map.set(f.id, prev.id); return this.record(n, 'skipped', 'Already copied', +f.size || 0);
    }
    if (f.md5Checksum && index) {
      const same = (index.byName.get(f.name) || []).find(x => x.md5Checksum === f.md5Checksum);
      if (same) { this.map.set(f.id, same.id); return this.record(n, 'skipped', 'Identical file already there', +f.size || 0); }
    }
    (f.mimeType === SHORTCUT ? shortcuts : tasks).push({ n, parent, root });
  }

  async openAccess(root, email, shares) {
    const f = root.f;
    if (f.mimeType !== FOLDER && !isNative(f.mimeType) && (+f.size || 0) <= SMALL) return 'stream'; // not worth a share
    if (!f.ownedByMe) return 'theirs';   // never change sharing on someone else's file
    try {
      if ((await this.src.permissions(f.id)).some(p => p.emailAddress && p.emailAddress.toLowerCase() === email.toLowerCase())) return 'shared';
      const entry = { owner: this.src.email, file: f.id, name: f.name, email };
      this.ledger.add(entry); shares.push(entry);
      entry.perm = (await this.src.grant(f.id, email)).id;
      this.ledger.add(entry);
      return 'shared';
    } catch (e) {
      if (e.reason === 'aborted' || e.reason === 'signin') throw e;
      if (e.reason === 'rate' || e.reason === 'sharingRateLimitExceeded') { await this.waitForLimit(); return this.openAccess(root, email, shares); }
      this.log('warn', `Couldn't give temporary access to "${f.name}" (${e.message}). Sending it through this computer instead.`);
      return 'blocked';
    }
  }
  async closeShares(shares) {
    while (shares.length) {
      const s = shares.pop();
      try { await removeShare(this.cleanSrc, s); this.ledger.remove(s); }
      catch (e) { this.log('err', `Couldn't remove temporary access to "${s.name}". DriveShift will try again next time it opens.`); }
    }
  }

  async one(t, mode) {
    const { n } = t;
    this.active.set(n.f.id, n.path); this.tick();
    try {
      for (;;) {
        try { const r = await this.copy(t, mode); this.map.set(n.f.id, r.id); this.record(n, r.status, r.detail, r.left); return; }
        catch (e) {
          if (e.reason !== 'rate') throw e;
          await this.waitForLimit();
        }
      }
    } catch (e) {
      if (e.reason === 'aborted' || e.reason === 'signin' || FATAL[e.reason]) throw e;
      this.record(n, 'failed', e.message);
    } finally { this.active.delete(n.f.id); this.tick(); }
  }

  // Google stops accounts at about 750 GB a day. Wait and try again rather than failing everything.
  waitForLimit() {
    if (!this.limit) {
      this.s.state = 'waiting'; this.s.note = 'Google has hit its limit for now (about 750 GB a day). Trying again every 30 minutes.';
      this.log('warn', this.s.note); this.tick();
      this.limit = Promise.race([sleep(this.limitWait, this.ctl.signal), new Promise(r => { this.wake = r; })]).finally(() => {
        this.limit = this.wake = null;
        if (this.s.state === 'waiting') { this.s.state = 'running'; this.s.note = ''; this.tick(); }
      });
    }
    return this.limit;
  }

  async copy({ n, parent }, mode) {
    const f = n.f, size = +f.size || 0, body = this.meta(f, parent);
    if (f.modifiedTime) body.modifiedTime = f.modifiedTime;
    const native = isNative(f.mimeType);
    const viewable = !f.capabilities || f.capabilities.canCopy !== false;
    if (mode !== 'stream' && mode !== 'blocked' && viewable) {
      for (let i = 0; ; i++) {
        try {
          const d = await this.dst.copy(f.id, body);
          if (f.md5Checksum && d.md5Checksum && d.md5Checksum !== f.md5Checksum) throw new Error('The copy doesn\'t match the original. Delete the copy and try again.');
          return { id: d.id, status: 'done', left: size };
        } catch (e) {
          if (e.status === 404 && mode === 'shared' && i < this.shareDelays.length) { await sleep(this.shareDelays[i], this.ctl.signal); continue; } // access takes a moment to spread
          if (![403, 404, 400].includes(e.status) || e.reason === 'rate' || FATAL[e.reason]) throw e;
          if (native && mode === 'shared' && e.status === 404) throw new Error('The new account can\'t see this file yet. Run the transfer again in a few minutes.');
          break;
        }
      }
    }
    if (!native) {
      let sent = 0;
      let d;
      try {
        d = await this.dst.upload({ ...body, mimeType: f.mimeType }, f.mimeType, size, (a, b) => this.src.range(f.id, a, b), k => { sent += k; this.s.bytes += k; this.tick(); });
      } catch (e) { this.s.bytes -= sent; throw e; }
      if (f.md5Checksum && d.md5Checksum && d.md5Checksum !== f.md5Checksum) throw new Error('The copy doesn\'t match the original. Delete the copy and try again.');
      return { id: d.id, status: 'done', left: size - sent };
    }
    const via = OFFICE[f.mimeType];
    if (!via) throw new Error('Google doesn\'t let other apps copy this kind of file. Recreate or share it by hand.');
    let buf;
    try { buf = await this.src.export(f.id, via); }
    catch (e) { if (e.reason === 'exportSizeLimitExceeded') throw new Error('Too big for Google to convert. Share it with the new account and use File → Make a copy.'); throw e; }
    const d = await this.dst.upload({ ...body, mimeType: f.mimeType }, via, buf.length, async (a, b) => buf.subarray(a, b + 1));
    return { id: d.id, status: 'converted', left: size, detail: 'Copied through Office format, so check the layout. Comments may be missing.' };
  }

  async shortcut({ n, parent }) {
    const target = n.f.shortcutDetails && this.map.get(n.f.shortcutDetails.targetId);
    if (!target) return this.record(n, 'failed', 'Shortcut to something outside this transfer');
    try {
      const d = await this.dst.create({ ...this.meta(n.f, parent), mimeType: SHORTCUT, shortcutDetails: { targetId: target } });
      this.map.set(n.f.id, d.id); this.record(n, 'done');
    } catch (e) { if (['aborted', 'signin'].includes(e.reason) || FATAL[e.reason]) throw e; this.record(n, 'failed', e.message); }
  }
}

async function removeShare(src, s) {
  let perm = s.perm;
  if (!perm) { // crashed between asking and hearing back: find it by address
    let list;
    try { list = await src.permissions(s.file); } catch (e) { if (e.status === 404) return; throw e; }
    const p = list.find(x => x.role === 'reader' && x.emailAddress && x.emailAddress.toLowerCase() === s.email.toLowerCase());
    if (!p) return;
    perm = p.id;
  }
  await src.revoke(s.file, perm);
}

function reportCsv(results) {
  // leading = + - @ would run as a formula when opened in Excel/Sheets
  const c = v => { v = String(v); if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; return '"' + v.replace(/"/g, '""') + '"'; };
  return '\ufeff' + [['Path', 'Result', 'Detail'], ...results.map(r => [r.path, r.status, r.detail])].map(r => r.map(c).join(',')).join('\r\n') + '\r\n';
}

module.exports = { scan, Job, removeShare, reportCsv };
