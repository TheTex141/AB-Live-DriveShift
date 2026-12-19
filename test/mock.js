// Stand-in for the parts of Google Drive v3 that DriveShift uses, including its awkward behaviour.
'use strict';
const http = require('http'), crypto = require('crypto');
const FOLDER = 'application/vnd.google-apps.folder', SC = 'application/vnd.google-apps.shortcut';
module.exports = async function mock(opt = {}) {
  const files = new Map(), sessions = new Map(), calls = { copy: 0, grant: 0, revoke: 0, media: 0, put: 0, del: 0 };
  const users = { old: 'old@gmail.com', new: 'new@gmail.com' };
  let seq = 0, signins = 0; const challenge = {};
  const m = { files, calls, opt, users };
  m.add = (owner, o) => { const id = o.id || 'f' + ++seq; const data = o.data;
    const f = { id, owner, name: 'x', mimeType: 'application/octet-stream', modifiedTime: '2025-03-04T05:06:07.000Z', trashed: false, perms: [{ id: 'own', role: 'owner', type: 'user', emailAddress: users[owner] }], ...o, parents: o.parents || ['root-' + owner] };
    if (data !== undefined) { f.size = String(data.length); f.md5Checksum = crypto.createHash('md5').update(data).digest('hex'); }
    files.set(id, f); return f; };
  const visible = (u, f) => { for (let x = f, n = 0; x && n < 50; x = files.get(x.parents[0]), n++) { const p = x.perms.find(p => p.emailAddress === users[u]); if (p && (!p.at || Date.now() >= p.at)) return true; } return false; };
  m.kids = (id) => [...files.values()].filter(f => f.parents.includes(id) && !f.trashed);
  const out = (u, f) => { const { data, perms, owner, ...r } = f; return { ...r, ownedByMe: owner === u, capabilities: { canCopy: f.noCopy !== true, canDownload: true } }; };
  const srv = http.createServer(async (req, res) => {
    const U = new URL(req.url, 'http://x'), P = U.pathname, Q = U.searchParams;
    const bufs = []; for await (const c of req) bufs.push(c); const body = Buffer.concat(bufs);
    const J = (c, o, h = {}) => { res.writeHead(c, { 'Content-Type': 'application/json', ...h }); res.end(o === undefined ? '' : JSON.stringify(o)); };
    const E = (c, reason, message = reason) => J(c, { error: { code: c, message, errors: [{ reason }] } });
    if (P === '/auth') { const u = signins++ % 2 ? 'new' : 'old'; const code = 'c-' + u; challenge[code] = Q.get('code_challenge'); J(200, {}); fetch(Q.get('redirect_uri') + '?' + new URLSearchParams({ code, state: Q.get('state') })); return; }
    if (P === '/release') return J(200, { tag_name: 'v9.9.9', html_url: 'https://github.com/TheTex141/AB-Live-DriveShift/releases', assets: [{ name: 'AB-LIVE-DriveShift-9.9.9-mac-universal.dmg', size: 200e6, browser_download_url: 'x' }] });
    if (P === '/token') { const b = new URLSearchParams(body.toString());
      if (b.get('client_secret') !== 'sec') return J(401, { error: 'invalid_client' });
      if (b.get('grant_type') === 'authorization_code') { const c = b.get('code');
        if (crypto.createHash('sha256').update(b.get('code_verifier')).digest('base64url') !== challenge[c]) return J(400, { error: 'bad pkce' });
        return J(200, { access_token: 'a-' + c.slice(2), refresh_token: 'r-' + c.slice(2), expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive' }); }
      return J(200, { access_token: 'a-' + b.get('refresh_token').slice(2), expires_in: 3600 }); }
    const u = (req.headers.authorization || '').replace('Bearer a-', ''); if (!users[u]) return E(401, 'authError');
    if (opt.fault) { const f = opt.fault(req.method, P, u, m); if (f === 'drop') return req.socket.destroy(); if (f) return E(f[0], f[1]); }
    if (P === '/drive/v3/about') return J(200, { user: { emailAddress: users[u], displayName: u }, storageQuota: { limit: '16106127360', usage: '1000000000' } });
    const fix = id => (id === 'root' ? 'root-' + u : id);
    const make = (b, extra) => { b.parents = (b.parents || ['root']).map(fix); if (b.parents[0] !== 'root-' + u && !files.has(b.parents[0])) return null; return m.add(u, { ...b, ...extra }); };
    if (P === '/drive/v3/files' && req.method === 'GET') { const q = Q.get('q'); let l;
      const par = q.match(/'([^']+)' in parents/), st = q.match(/value='([^']+)'/);
      if (/^sharedWithMe/.test(q)) l = [...files.values()].filter(f => f.owner !== u && f.perms.some(p => p.emailAddress === users[u]));
      else l = m.kids(fix(par[1]));
      if (st) l = l.filter(f => f.appProperties && f.appProperties.abSrc === st[1]);
      l.sort((a, b) => (b.mimeType === FOLDER) - (a.mimeType === FOLDER) || a.name.localeCompare(b.name));
      const a = +Q.get('pageToken') || 0, pg = opt.page || 1000;
      return J(200, { files: l.slice(a, a + pg).map(f => out(u, f)), ...(a + pg < l.length ? { nextPageToken: String(a + pg) } : {}) }); }
    if (P === '/drive/v3/files' && req.method === 'POST') { const f = make(JSON.parse(body), {}); if (!f) return E(404, 'notFound'); if (opt.after && opt.after('create', f)) return req.socket.destroy(); return J(200, out(u, f)); }
    if (P === '/upload/drive/v3/files') { const id = 's' + ++seq; sessions.set(id, { b: JSON.parse(body), got: Buffer.alloc(0), type: req.headers['x-upload-content-type'], len: +req.headers['x-upload-content-length'] }); return J(200, {}, { Location: `${m.url}/session/${id}` }); }
    let x;
    if ((x = P.match(/^\/session\/(.+)/))) { calls.put++; const s = sessions.get(x[1]); const r = req.headers['content-range'].match(/bytes (?:(\d+)-(\d+)|\*)\/(\d+)/);
      if (r[1] !== undefined) { if (+r[1] !== s.got.length) return E(400, 'badRange'); const half = opt.partial && opt.partial-- > 0; s.got = Buffer.concat([s.got, half ? body.subarray(0, 262144) : body]); if (half) return E(503, 'backendError'); }
      if (s.got.length < s.len) return J(308, undefined, s.got.length ? { Range: `bytes=0-${s.got.length - 1}` } : {});
      if (!s.f) s.f = make(s.b, /google-apps/.test(s.b.mimeType) ? {} : { data: s.got }); return J(200, out(u, s.f)); }
    if ((x = P.match(/^\/drive\/v3\/files\/([^/]+)(?:\/([a-z]+))?(?:\/(.+))?$/))) {
      const f = files.get(x[1]); if (!f || !visible(u, f)) return E(404, 'notFound', 'File not found: ' + x[1]);
      if (x[2] === 'copy') { calls.copy++; if (f.noCopy || /site$/.test(f.mimeType)) return E(403, 'cannotCopyFile');
        const n = make(JSON.parse(body), { mimeType: f.mimeType, data: f.data }); if (opt.after && opt.after('copy', n)) return req.socket.destroy(); return J(200, out(u, n)); }
      if (x[2] === 'export') return f.big ? E(403, 'exportSizeLimitExceeded') : (res.end('office:' + f.name));
      if (x[2] === 'permissions') {
        if (req.method === 'GET') return J(200, { permissions: f.perms });
        if (f.owner !== u) throw new Error('touched sharing on a file it does not own');
        if (req.method === 'POST') { calls.grant++; if (opt.noShare) return E(403, 'sharingNotAllowed', 'Sharing outside the organisation is off'); if (Q.get('sendNotificationEmail') !== 'false') throw new Error('would email');
          const p = { id: 'p' + ++seq, ...JSON.parse(body), at: Date.now() + (opt.delay || 0) }; f.perms.push(p); return J(200, { id: p.id }); }
        calls.revoke++; f.perms = f.perms.filter(p => p.id !== x[3]); return J(204); }
      if (Q.get('alt') === 'media') { calls.media++; const [, a, b] = req.headers.range.match(/(\d+)-(\d+)/); res.writeHead(206); return res.end(f.data.subarray(+a, +b + 1)); }
      if (req.method === 'DELETE') { calls.del++; return J(204); }
    }
    E(400, 'unhandled', req.method + ' ' + req.url);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  m.url = 'http://127.0.0.1:' + srv.address().port; m.close = () => { srv.close(); srv.closeAllConnections(); };
  m.tree = (id, pre = '') => m.kids(id).sort((a, b) => a.name.localeCompare(b.name)).flatMap(f => [pre + f.name + (f.mimeType === FOLDER ? '/' : ''), ...(f.mimeType === FOLDER ? m.tree(f.id, pre + f.name + '/') : [])]);
  m.FOLDER = FOLDER; m.SC = SC; return m;
};
