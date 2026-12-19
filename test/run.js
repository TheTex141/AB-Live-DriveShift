'use strict';
const assert = require('assert'), crypto = require('crypto');
const mock = require('./mock'); const { Drive, signIn, parseClient } = require('../src/google'); const { scan, Job, removeShare, reportCsv } = require('../src/transfer');
const DOC = 'application/vnd.google-apps.document', SHEET = 'application/vnd.google-apps.spreadsheet', FORM = 'application/vnd.google-apps.form';
const client = { id: 'cid', secret: 'sec' };
async function env(opt) {
  const m = await mock(opt); const ep = { api: m.url, token: m.url + '/token', auth: m.url + '/auth' };
  const mk = u => new Drive(client, { refresh: 'r-' + u }, ep, { backoff: 5 });
  const src = mk('old'), dst = mk('new'); await src.about(); await dst.about();
  const led = []; const ledger = { add(e) { this.remove(e); led.push(e); }, remove(e) { const i = led.findIndex(x => x.file === e.file); if (i >= 0) led.splice(i, 1); } };
  const job = async (extra = {}) => { const items = await src.children('root'); const tree = await scan(src, items); return new Job({ src, dst, tree, destId: 'root', ledger, emit: extra.emit || (() => {}), shareDelays: [20, 40, 80, 200, 400], ...extra }); };
  return { m, src, dst, led, job, ep, run: async e => (await job(e)).run() };
}
const big = n => crypto.randomBytes(n);
function seed(m) {
  const d = m.add('old', { name: 'Shows', mimeType: m.FOLDER }), s = m.add('old', { name: '2025', mimeType: m.FOLDER, parents: [d.id] });
  m.add('old', { name: 'Empty', mimeType: m.FOLDER, parents: [d.id] });
  m.add('old', { name: 'run order', mimeType: SHEET, parents: [d.id] }); const v = m.add('old', { name: 'vt.mov', data: big(3e6), parents: [s.id] });
  for (let i = 0; i < 30; i++) m.add('old', { name: `clip ${i}.txt`, data: Buffer.from('c' + i), parents: [s.id] });
  m.add('old', { name: 'to vt', mimeType: m.SC, parents: [d.id], shortcutDetails: { targetId: v.id } });
  m.add('old', { name: 'loose.txt', data: Buffer.from('loose') }); m.add('old', { name: 'zero.txt', data: Buffer.alloc(0) });
  return { d, s, v };
}
const clean = e => { assert.equal(e.led.length, 0, 'ledger empty'); for (const f of e.m.files.values()) assert(f.owner !== 'old' || f.perms.every(p => p.emailAddress !== 'new@gmail.com'), 'temporary access left on ' + f.name); assert.equal(e.m.calls.del, 0); };
const tests = {
  async 'copies a whole tree, server-side, and tidies up'() { const e = await env({ delay: 100, page: 7 }); seed(e.m); const r = await e.run();
    assert.equal(r.summary.state, 'done'); assert.equal(r.summary.failed, 0); assert.deepEqual(e.m.tree('root-new'), e.m.tree('root-old')); assert.equal(e.m.calls.grant, 1); assert.equal(e.m.calls.media, 1); clean(e);
    const c = [...e.m.files.values()].find(f => f.owner === 'new' && f.name === 'to vt'); assert.equal(e.m.files.get(c.shortcutDetails.targetId).owner, 'new');
    const v = [...e.m.files.values()].find(f => f.owner === 'new' && f.name === 'vt.mov'); assert.equal(v.modifiedTime, '2025-03-04T05:06:07.000Z'); assert.equal(r.summary.bytes, r.summary.totalBytes); return e; },
  async 'second run copies nothing'() { const e = await env(); seed(e.m); await e.run(); const n = e.m.files.size, r = await e.run(); assert.equal(e.m.files.size, n); assert.equal(r.summary.done, 0); assert.equal(r.summary.skipped, 35); return e; },
  async 'stop then rerun completes with no duplicates'() { const e = await env(); seed(e.m); const j = await e.job(); const p = j.run(); while (j.s.done < 8) await new Promise(r => setTimeout(r, 2)); j.stop(); const r = await p; assert.equal(r.summary.state, 'stopped'); clean(e); await e.run(); assert.deepEqual(e.m.tree('root-new'), e.m.tree('root-old')); return e; },
  async 'sharing blocked: streams files, converts docs'() { const e = await env({ noShare: true }); const { v } = seed(e.m); const r = await e.run(); assert.equal(r.summary.converted, 1); assert.equal(r.summary.failed, 0); assert.deepEqual(e.m.tree('root-new'), e.m.tree('root-old')); assert([...e.m.files.values()].some(f => f.owner === 'new' && f.md5Checksum === v.md5Checksum)); clean(e); return e; },
  async 'large upload survives a cut-off chunk'() { const e = await env({ noShare: true, partial: 2 }); const f = e.m.add('old', { name: 'big.mov', data: big(37e6) }); const r = await e.run(); assert.equal(r.summary.failed, 0); assert.equal(e.m.kids('root-new')[0].md5Checksum, f.md5Checksum); assert.equal(r.summary.bytes, 37e6); return e; },
  async 'reply lost after a copy: no duplicate'() { let n = 0; const e = await env({ after: () => n++ % 5 === 0 }); seed(e.m); const r = await e.run(); assert(n > 5); assert.equal(r.summary.failed, 0); assert.deepEqual(e.m.tree('root-new'), e.m.tree('root-old')); return e; },
  async 'daily limit: waits, then carries on'() { let until = 0; const t0 = Date.now(); const e = await env({ fault: (mth, p) => p.endsWith('/copy') && Date.now() < until ? [403, 'userRateLimitExceeded'] : 0 }); until = t0 + 700; seed(e.m); let waited = 0; const r = await e.run({ limitWait: 100, emit: (c, d) => { if (d.state === 'waiting') waited++; } }); assert(waited); assert.equal(r.summary.state, 'done'); assert.equal(r.summary.failed, 0); clean(e); return e; },
  async 'full drive stops with a clear message'() { const e = await env({ fault: (mth, p) => p.endsWith('/copy') ? [403, 'storageQuotaExceeded'] : 0 }); seed(e.m); const r = await e.run(); assert.equal(r.summary.state, 'error'); assert.match(r.summary.note, /full/); clean(e); return e; },
  async 'copy-protected and uncopyable files'() { const e = await env(); e.m.add('old', { name: 'locked.pdf', data: big(1000), noCopy: true, parents: [e.m.add('old', { name: 'F', mimeType: e.m.FOLDER }).id] }); e.m.add('old', { name: 'site', mimeType: 'application/vnd.google-apps.site' }); e.m.add('old', { name: 'f', mimeType: FORM }); const r = await e.run(); assert.equal(r.summary.done, 2); assert.equal(r.summary.failed, 1); assert.match(r.results.find(x => x.status === 'failed').detail, /by hand/); clean(e); return e; },
  async 'never changes sharing on someone else\'s file'() { const e = await env(); e.m.users.third = 'third@x.com'; e.m.add('third', { name: 'theirs.mov', data: big(21e6), parents: ['root-old'], perms: [{ id: 'q', role: 'writer', emailAddress: 'old@gmail.com' }] }); const r = await e.run(); assert.equal(r.summary.done, 1); assert.equal(e.m.calls.grant, 0); return e; },
  async 'keeps access that was already there'() { const e = await env(); const d = e.m.add('old', { name: 'D', mimeType: e.m.FOLDER }); d.perms.push({ id: 'mine', role: 'writer', emailAddress: 'new@gmail.com' }); e.m.add('old', { name: 'a', mimeType: DOC, parents: [d.id] }); await e.run(); assert.equal(d.perms.length, 2); assert.equal(e.m.calls.revoke, 0); return e; },
  async 'merges into a same-named folder; twins stay separate; identical file skipped, different one kept'() { const e = await env(); e.m.add('new', { name: 'X', mimeType: e.m.FOLDER }); for (const t of ['1', '2']) e.m.add('old', { name: 'a' + t, data: Buffer.from(t), parents: [e.m.add('old', { name: 'X', mimeType: e.m.FOLDER }).id] }); e.m.add('new', { name: 's', data: Buffer.from('same') }); e.m.add('old', { name: 's', data: Buffer.from('same') }); e.m.add('new', { name: 't', data: Buffer.from('mine') }); e.m.add('old', { name: 't', data: Buffer.from('other') }); await e.run(); const k = e.m.kids('root-new'); assert.equal(k.filter(f => f.name === 'X').length, 2); assert.equal(k.filter(f => f.name === 's').length, 1); assert.equal(k.filter(f => f.name === 't').length, 2); return e; },
  async 'crash leftovers are removed later'() { const e = await env(); const d = e.m.add('old', { name: 'D', mimeType: e.m.FOLDER }); await e.src.grant(d.id, 'new@gmail.com'); await removeShare(e.src, { file: d.id, email: 'new@gmail.com' }); assert.equal(d.perms.length, 1); return e; },
  async 'sign-in, expired token, bad client file, report'() { const e = await env(); const t = await signIn(client, u => fetch(u), e.ep); assert.equal(t.refresh, 'r-old'); e.src.tokens.access = 'nope'; await e.src.about(); assert.throws(() => parseClient('{"web":{}}'), /Desktop app/); assert.match(reportCsv([{ path: '=1+1', status: 'done', detail: 'a"b' }]), /"'=1\+1","done","a""b"/); return e; },
  async 'updater picks the right file'() { const u = require('../src/updater'); assert(u.isNewer('1.0.0', 'v1.0.1')); assert(!u.isNewer('1.0.1', 'v1.0.1')); const a = ['mac-universal.dmg', 'win-x64.exe', 'win-portable.exe'].map(n => ({ name: 'AB.LIVE.DriveShift-1.0.1-' + n })); assert.match(u.pickAsset(a, 'mac').name, /dmg/); assert.match(u.pickAsset(a, 'win-portable').name, /portable/); return env(); }
};
(async () => { let bad = 0; for (const [n, f] of Object.entries(tests)) { try { (await f()).m.close(); console.log('ok   ' + n); } catch (e) { bad++; console.log('FAIL ' + n + '\n' + e.stack); } } process.exit(bad ? 1 : 0); })();
