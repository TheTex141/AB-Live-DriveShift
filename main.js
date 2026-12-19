'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, powerSaveBlocker, net } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { Drive, signIn, parseClient, FOLDER } = require('./src/google');
const { scan, Job, removeShare, reportCsv } = require('./src/transfer');
const updater = require('./src/updater');

const mock = !app.isPackaged && process.env.DRIVESHIFT_MOCK;   // tests only
if (mock && process.env.DRIVESHIFT_DATA) app.setPath('userData', process.env.DRIVESHIFT_DATA);
const EP = {
  api: mock || 'https://www.googleapis.com',
  token: mock ? mock + '/token' : 'https://oauth2.googleapis.com/token',
  auth: mock ? mock + '/auth' : 'https://accounts.google.com/o/oauth2/v2/auth'
};
const openUrl = u => (mock ? fetch(u).catch(() => {}) : shell.openExternal(u));
if (!app.requestSingleInstanceLock()) app.quit();

let scanSeq = 0, updating = false, latest = null;
let win, job = null, plan = null, signing = null, last = null, quitting = false;
const acc = { a: null, b: null };
const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };
const file = n => path.join(app.getPath('userData'), n);

// ---------- saved state. The sign-ins are only ever written encrypted (Keychain / Windows DPAPI). ----------
let vault = { client: null, tokens: {} };
function loadVault() { try { vault = JSON.parse(safeStorage.decryptString(fs.readFileSync(file('vault.bin')))); } catch {} }
function saveVault() {
  try { if (safeStorage.isEncryptionAvailable()) { fs.writeFileSync(file('vault.bin'), safeStorage.encryptString(JSON.stringify(vault))); return; } } catch {}
  send('log', { level: 'warn', msg: 'Couldn\'t use the system keychain, so you\'ll need to connect again next time.' });
}
const ledger = {
  all() { try { return JSON.parse(fs.readFileSync(file('shares.json'), 'utf8')); } catch { return []; } },
  put(l) { fs.writeFileSync(file('shares.json'), JSON.stringify(l)); },
  same: (x, y) => x.file === y.file && x.email === y.email,
  add(e) { this.put([...this.all().filter(x => !this.same(x, e)), e]); },
  remove(e) { this.put(this.all().filter(x => !this.same(x, e))); }
};
async function tidyShares(d) {
  if (job) return;
  for (const s of ledger.all().filter(x => x.owner === d.email)) {
    try { await removeShare(d, s); ledger.remove(s); send('log', { level: 'info', msg: `Removed leftover temporary access to "${s.name}"` }); } catch {}
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1360, height: 880, minWidth: 1000, minHeight: 680, backgroundColor: '#06080C', title: 'AB LIVE DriveShift',
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  win.setMenuBarVisibility(false);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', e => {
    if (!job || quitting) return;
    e.preventDefault();
    const r = dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep transferring', 'Stop and quit'], defaultId: 0, cancelId: 0,
      message: 'A transfer is still running', detail: 'If you stop now, run the same transfer again later and it will carry on from here.' });
    if (r === 1) { quitting = true; if (job) { job.stop(); job.finished.finally(() => app.quit()); } else app.quit(); }
  });
}
app.whenReady().then(() => { loadVault(); createWindow(); });
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());

// ---------- accounts ----------
async function attach(side, tokens) {
  const d = new Drive(vault.client, tokens, EP);
  const info = await d.about();
  const other = acc[side === 'a' ? 'b' : 'a'];
  if (other && other.email === info.email) throw new Error(`${info.email} is already connected on the other side. Choose your other account.`);
  acc[side] = d;
  tidyShares(d);
  return info;
}
const need = side => { if (!['a', 'b'].includes(side) || !acc[side]) throw new Error('Connect this account first'); return acc[side]; };
const idle = () => { if (updating) throw new Error('An update is being installed'); if (job) throw new Error('Wait for the transfer to finish, or stop it first'); };

const handlers = {
  async start() {
    const out = { client: !!vault.client, a: null, b: null, errors: {} };
    if (vault.client) for (const s of ['a', 'b']) if (vault.tokens[s]) {
      try { out[s] = await attach(s, { refresh: vault.tokens[s] }); } catch (e) { out.errors[s] = e.message; }
    }
    return out;
  },
  setClient(text) {
    idle(); const c = parseClient(text);
    if (!vault.client || vault.client.id !== c.id) { vault.tokens = {}; acc.a = acc.b = null; }
    vault.client = c; saveVault(); return true;
  },
  async pickClient() {
    const r = await dialog.showOpenDialog(win, { title: 'Choose the JSON file from Google', filters: [{ name: 'JSON', extensions: ['json'] }], properties: ['openFile'] });
    return r.canceled ? false : handlers.setClient(fs.readFileSync(r.filePaths[0], 'utf8'));
  },
  async connect(side) {
    idle(); if (!vault.client) throw new Error('Finish the Google setup first');
    if (signing) signing.abort();
    const ctl = signing = new AbortController();
    try {
      const t = await signIn(vault.client, openUrl, EP, ctl.signal);
      const info = await attach(side, t);
      vault.tokens[side] = t.refresh; saveVault();
      if (win) win.focus();
      return info;
    } finally { if (signing === ctl) signing = null; }
  },
  cancelConnect() { if (signing) signing.abort(); },
  disconnect(side) { idle(); need(side); acc[side] = null; plan = null; delete vault.tokens[side]; saveVault(); },
  about: side => need(side).about(),
  list: (side, id) => (id === 'shared' ? need(side).sharedWithMe() : need(side).children(id)),
  mkdir(side, parent, name) { name = String(name).trim(); if (!name) throw new Error('Give the folder a name'); return need(side).create({ name, parents: [parent], mimeType: FOLDER }); },

  // ---------- transfer ----------
  async scan({ from, items, dest }) {
    idle(); const to = from === 'a' ? 'b' : 'a', src = need(from), dst = need(to);
    plan = null; const seq = ++scanSeq;
    const tree = await scan(src, items, s => send('scan', { ...s }));
    const info = await dst.about();
    if (seq !== scanSeq) throw new Error('Cancelled');
    idle(); plan = { src, dst, tree, dest };
    return { sum: tree.sum, free: info.limit === null ? null : info.limit - info.used, from: src.email, to: dst.email };
  },
  go() {
    idle(); if (!plan) throw new Error('Nothing to transfer');
    const p = plan; plan = null;
    let t = 0, pend = null;
    const emit = (ch, d) => {
      if (ch !== 'progress') return send(ch, d);
      pend = d; if (t) return;
      t = setTimeout(() => { t = 0; send('progress', pend); }, 150);
    };
    job = new Job({ src: p.src, dst: p.dst, tree: p.tree, destId: p.dest, ledger, emit });
    const awake = powerSaveBlocker.start('prevent-app-suspension');
    job.finished = job.run().then(r => { last = r.results; job = null; clearTimeout(t); t = 0; send('progress', { ...r.summary, active: [] });
      send('finished', { summary: r.summary, issues: r.results.filter(x => x.status === 'failed' || x.status === 'converted') }); })
      .finally(() => { job = null; powerSaveBlocker.stop(awake); });
  },
  stop() { if (job) job.stop(); },
  resume() { if (job) job.resumeNow(); },
  async report() {
    if (!last) return;
    const r = await dialog.showSaveDialog(win, { defaultPath: 'DriveShift report.csv' });
    if (!r.canceled) fs.writeFileSync(r.filePath, reportCsv(last));
  },
  // ---------- updates (same GitHub Releases updater as RouteBridge) ----------
  version: () => app.getVersion(),
  async checkUpdate() { return (latest = await updater.checkLatest(mock ? (u, o) => fetch(mock + '/release', o) : (u, o) => net.fetch(u, o), app.getVersion())); },
  async installUpdate() {
    idle();
    if (!latest || !latest.newer) throw new Error('Already on the latest version');
    if (!latest.asset) { shell.openExternal(latest.url); throw new Error('There\'s no download for this computer in the release, so the release page has been opened instead'); }
    updating = true;
    try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'driveshift-'));
      const dest = path.join(dir, latest.asset.name.replace(/[^\w.\-]+/g, '_'));
      await updater.download((u, o) => net.fetch(u, o), latest.asset.url, dest, p => send('update', p));
      const r = updater.install(dest, app, latest.flavour);
      if (r.mode === 'restart') setTimeout(() => app.quit(), 400);
      else { shell.openPath(dest); updating = false; }
      return r;
    } catch (e) { updating = false; throw e; }
  },
  open(url) { if (/^https:\/\/((console\.cloud|drive)\.google\.com|github\.com\/TheTex141)\//.test(String(url))) return openUrl(url); }
};
// Errors are returned rather than thrown so the window shows the plain message, not Electron's wrapper.
for (const [k, fn] of Object.entries(handlers)) ipcMain.handle(k, async (e, ...a) => { try { return { ok: await fn(...a) }; } catch (err) { return { err: err.message }; } });
