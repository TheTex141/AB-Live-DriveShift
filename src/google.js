// Google sign-in (installed-app flow: loopback + PKCE) and a small Drive v3 client with retries.
'use strict';
const http = require('http');
const crypto = require('crypto');

const SCOPE = 'https://www.googleapis.com/auth/drive';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const FIELDS = 'id,name,mimeType,size,md5Checksum,modifiedTime,createdTime,description,starred,ownedByMe,parents,appProperties,shortcutDetails,capabilities(canCopy,canDownload)';

class DriveError extends Error {
  constructor(message, status, reason) { super(message); this.status = status || 0; this.reason = reason || ''; }
}
const sleep = (ms, signal) => new Promise((res, rej) => {
  if (signal && signal.aborted) return rej(new DriveError('Stopped', 0, 'aborted'));
  const stop = () => { clearTimeout(t); rej(new DriveError('Stopped', 0, 'aborted')); };
  const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', stop); res(); }, ms);
  if (signal) signal.addEventListener('abort', stop, { once: true });
});
const b64url = b => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

function parseClient(text) {
  let j; try { j = JSON.parse(text); } catch { throw new Error('That file isn\'t the JSON Google gave you'); }
  if (j.web) throw new Error('That is a "Web application" client. Create one with the type "Desktop app" instead.');
  const c = j.installed;
  if (!c || !c.client_id || !c.client_secret) throw new Error('No Desktop app client found in that file');
  return { id: c.client_id, secret: c.client_secret };
}

// Opens Google's sign-in page in the normal browser and waits for it to come back.
function signIn(client, openUrl, ep, signal) {
  return new Promise((resolve, reject) => {
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(24));
    let redirect, done = false;
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); srv.close(); if (srv.closeIdleConnections) srv.closeIdleConnections(); fn(v); };
    const srv = http.createServer(async (req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname !== '/' || u.searchParams.get('state') !== state) { res.writeHead(404); return res.end(); }
      const page = (h, p) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(`<!doctype html><title>DriveShift</title><body style="background:#06080C;color:#F2F2F2;font:18px system-ui;display:grid;place-items:center;height:100vh;margin:0"><div style="text-align:center"><h1>${h}</h1><p>${p}</p></div>`); };
      if (u.searchParams.get('error')) { page('Not connected', 'You can close this tab.'); return finish(reject, new Error('Google sign-in was cancelled or refused')); }
      try {
        const r = await fetch(ep.token, { method: 'POST', body: new URLSearchParams({
          code: u.searchParams.get('code') || '', client_id: client.id, client_secret: client.secret,
          redirect_uri: redirect, grant_type: 'authorization_code', code_verifier: verifier }) });
        const t = await r.json();
        if (!r.ok) throw new Error(t.error_description || t.error || 'Google refused the sign-in');
        if (!String(t.scope || '').split(' ').includes(SCOPE)) throw new Error('Drive access wasn\'t ticked. Connect again and tick the Google Drive box.');
        if (!t.refresh_token) throw new Error('Google didn\'t return a lasting sign-in. Try connecting again.');
        page('Connected', 'Go back to DriveShift. You can close this tab.');
        finish(resolve, { refresh: t.refresh_token, access: t.access_token, exp: Date.now() + (t.expires_in - 60) * 1000 });
      } catch (e) { page('Not connected', 'Go back to DriveShift for details.'); finish(reject, e); }
    });
    const timer = setTimeout(() => finish(reject, new Error('Sign-in timed out. Try again.')), 5 * 60e3);
    if (signal) signal.addEventListener('abort', () => finish(reject, new Error('Sign-in cancelled')), { once: true });
    srv.on('error', e => finish(reject, e));
    srv.listen(0, '127.0.0.1', () => {
      redirect = `http://127.0.0.1:${srv.address().port}/`;
      openUrl(ep.auth + '?' + new URLSearchParams({
        client_id: client.id, redirect_uri: redirect, response_type: 'code', scope: SCOPE, state,
        code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
        access_type: 'offline', prompt: 'select_account consent' }));
    });
  });
}

const RATE = /^(userRateLimitExceeded|rateLimitExceeded|quotaExceeded)$/;

class Drive {
  constructor(client, tokens, ep, opts = {}) {
    this.client = client; this.tokens = tokens; this.ep = ep; this.signal = opts.signal || null;
    this.backoff = opts.backoff || 1000; this.tries = opts.tries || 6; this.refreshing = null;
  }
  with(signal) { const d = Object.create(this); d.signal = signal; d.root = this.root || this; return d; }

  async token(force) {
    const me = this.root || this;
    if (!force && me.tokens.access && me.tokens.exp > Date.now()) return me.tokens.access;
    if (!me.refreshing) me.refreshing = (async () => {
      const r = await fetch(me.ep.token, { method: 'POST', signal: AbortSignal.timeout(60e3), body: new URLSearchParams({
        client_id: me.client.id, client_secret: me.client.secret, refresh_token: me.tokens.refresh, grant_type: 'refresh_token' }) });
      const t = await r.json().catch(() => ({}));
      if (!r.ok) {
        if (t.error === 'invalid_grant' || t.error === 'invalid_client') throw new DriveError(`Google sign-in for ${me.email || 'this account'} has expired. Disconnect it and connect again.`, 401, 'signin');
        throw new DriveError('Google sign-in service error', r.status || 500, 'backendError');
      }
      me.tokens.access = t.access_token; me.tokens.exp = Date.now() + (t.expires_in - 60) * 1000;
    })().finally(() => { me.refreshing = null; });
    await me.refreshing;
    return me.tokens.access;
  }

  // Raw request. `ambiguous` is asked before re-sending a write whose result we never heard,
  // and returns the already-created file if the first attempt did go through.
  async req(method, url, { body, headers = {}, raw, ok, ambiguous } = {}) {
    if (!/^https?:/.test(url)) url = this.ep.api + url;
    let forced = false;
    for (let i = 0; ; i++) {
      let res, err;
      try {
        const token = await this.token();
        const sig = [AbortSignal.timeout(raw || body instanceof Uint8Array ? 15 * 60e3 : 5 * 60e3)];
        if (this.signal) sig.push(this.signal);
        res = await fetch(url, { method, body, signal: AbortSignal.any(sig), headers: { ...headers, Authorization: 'Bearer ' + token } });
        if (res.ok || (ok && ok.includes(res.status))) {
          if (raw === 'response') { await res.arrayBuffer(); return res; }
          if (raw === 'buffer') return Buffer.from(await res.arrayBuffer());
          return res.status === 204 ? null : await res.json();
        }
        const j = await res.json().catch(() => ({}));
        const e = j.error || {};
        err = new DriveError(e.message || `Google returned ${res.status}`, res.status, (e.errors && e.errors[0] && e.errors[0].reason) || '');
      } catch (e) {
        if (this.signal && this.signal.aborted) throw new DriveError('Stopped', 0, 'aborted');
        err = e instanceof DriveError ? e : new DriveError('Connection to Google was interrupted', 0, 'network');
      }
      if (err.reason === 'signin') throw err;
      if (err.status === 401 && !forced) { forced = true; await this.token(true); continue; }
      const rate = err.status === 429 || (err.status === 403 && RATE.test(err.reason));
      const flaky = err.reason === 'network' || err.status >= 500;
      if (!(rate || flaky) || i >= this.tries - 1) { if (rate) err.reason = 'rate'; throw err; }
      await sleep(Math.min(this.backoff * 2 ** i, 64e3) + Math.random() * this.backoff, this.signal);
      if (flaky && ambiguous) { const hit = await ambiguous(); if (hit) return hit; }
    }
  }
  q(path, params) { return path + '?' + new URLSearchParams({ supportsAllDrives: 'true', ...params }); }
  json(method, path, params, body, extra = {}) {
    return this.req(method, this.q(path, params), { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, ...extra });
  }

  async about() {
    const a = await this.req('GET', '/drive/v3/about?fields=user(displayName,emailAddress),storageQuota(limit,usage)');
    (this.root || this).email = a.user.emailAddress;
    const q = a.storageQuota || {};
    return { email: a.user.emailAddress, name: a.user.displayName, used: +q.usage || 0, limit: q.limit ? +q.limit : null };
  }
  async list(q) {
    const out = []; let pageToken;
    do {
      const r = await this.req('GET', this.q('/drive/v3/files', { q, pageSize: '1000', fields: `nextPageToken,files(${FIELDS})`,
        orderBy: 'folder,name_natural', includeItemsFromAllDrives: 'true', ...(pageToken ? { pageToken } : {}) }));
      out.push(...r.files); pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }
  children(id) { return this.list(`'${esc(id)}' in parents and trashed = false`); }
  sharedWithMe() { return this.list('sharedWithMe = true and trashed = false'); }
  findStamp(srcId, parent) {
    return this.list(`appProperties has { key='abSrc' and value='${esc(srcId)}' } and '${esc(parent)}' in parents and trashed = false`).then(l => l[0] || null);
  }
  stampHit(body) {
    const s = body.appProperties && body.appProperties.abSrc;
    return s ? { ambiguous: () => this.findStamp(s, body.parents[0]) } : {};
  }
  create(body) { return this.json('POST', '/drive/v3/files', { fields: FIELDS }, body, this.stampHit(body)); }
  copy(id, body) { return this.json('POST', `/drive/v3/files/${id}/copy`, { fields: FIELDS }, body, this.stampHit(body)); }
  async permissions(id) {
    return (await this.req('GET', this.q(`/drive/v3/files/${id}/permissions`, { pageSize: '100', fields: 'permissions(id,emailAddress,role,type)' }))).permissions || [];
  }
  grant(id, email) {
    return this.json('POST', `/drive/v3/files/${id}/permissions`, { sendNotificationEmail: 'false', fields: 'id' }, { type: 'user', role: 'reader', emailAddress: email });
  }
  revoke(id, perm) { return this.req('DELETE', this.q(`/drive/v3/files/${id}/permissions/${perm}`, {}), { ok: [404], raw: 'response' }); }
  range(id, from, to) { return this.req('GET', this.q(`/drive/v3/files/${id}`, { alt: 'media' }), { raw: 'buffer', headers: { Range: `bytes=${from}-${to}` } }); }
  export(id, mime) { return this.req('GET', `/drive/v3/files/${id}/export?` + new URLSearchParams({ mimeType: mime }), { raw: 'buffer' }); }

  // Resumable upload. read(from, to) supplies bytes; Google tells us where to carry on from after any hiccup.
  async upload(body, contentType, size, read, onBytes) {
    const start = await this.json('POST', '/upload/drive/v3/files', { uploadType: 'resumable', fields: FIELDS }, body, { raw: 'response',
      headers: { 'Content-Type': 'application/json', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(size) } });
    const url = start.headers.get('location');
    const CH = 16 * 1024 * 1024;
    let off = 0, fails = 0;
    const after = async res => {
      if (res.status !== 308) return JSON.parse(await res.text());
      const r = res.headers.get('range'); off = r ? +r.split('-')[1] + 1 : 0; return null;
    };
    const put = async (headers, chunk) => {
      const sig = [AbortSignal.timeout(30 * 60e3)]; if (this.signal) sig.push(this.signal);
      const res = await fetch(url, { method: 'PUT', body: chunk, headers: { ...headers, Authorization: 'Bearer ' + await this.token() }, signal: AbortSignal.any(sig) });
      if (!res.ok && res.status !== 308) {
        const j = await res.json().catch(() => ({})), e = j.error || {};
        throw new DriveError(e.message || `Upload failed (${res.status})`, res.status, (e.errors && e.errors[0] && e.errors[0].reason) || '');
      }
      return res;
    };
    let query = false;
    for (;;) {
      try {
        let file;
        if (query || size === 0) file = await after(await put({ 'Content-Range': `bytes */${size}` }));
        else {
          const chunk = await read(off, Math.min(off + CH, size) - 1);
          const had = off;
          file = await after(await put({ 'Content-Range': `bytes ${off}-${off + chunk.length - 1}/${size}` }, chunk));
          if (onBytes) onBytes(file ? size - had : off - had);
          if (file || off > had) fails = 0;
        }
        query = false;
        if (file) return file;
      } catch (e) {
        if (this.signal && this.signal.aborted) throw new DriveError('Stopped', 0, 'aborted');
        const st = e.status || 0;
        if (e.reason === 'signin') throw e;
        const rate = st === 429 || (st === 403 && RATE.test(e.reason));
        if (rate && fails >= 4) { e.reason = 'rate'; throw e; }
        if (st === 401 && fails < 2) await this.token(true);
        else if ((st && st < 500 && !rate) || fails >= 6) throw e.reason !== undefined ? e : new DriveError('Upload was interrupted', 0, 'network');
        await sleep(Math.min(this.backoff * 2 ** fails, 64e3), this.signal);
        fails++; query = true;
      }
    }
  }
}

module.exports = { Drive, DriveError, signIn, parseClient, sleep, FOLDER, SHORTCUT };
