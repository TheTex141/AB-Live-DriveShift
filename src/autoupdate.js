// Automatic updates, the same in every AB LIVE desktop app: look shortly after opening and every four hours, download quietly,
// then install when asked ("Restart now") or when the app is next closed. Nothing ever restarts on its own.
'use strict';
const fs = require('fs'), path = require('path');

// o: { updater, app, net, powerMonitor, send(state), enabled(), busy() -> reason or '', beforeQuit(), fetch? }
module.exports = function autoUpdate(o) {
  const { app, updater } = o, dir = () => path.join(app.getPath('userData'), 'updates'), fl = updater.flavour();
  const get = o.fetch || ((u, x) => o.net.fetch(u, x));
  let st = { state: 'idle', current: app.getVersion() }, staged = null, installing = false, running = null;
  const set = (x) => { st = { ...st, ...x }; o.send(st); return st; };
  const on = () => { try { return o.enabled() !== false; } catch { return true; } };

  async function look() {
    try {
      set({ state: 'checking', error: '' });
      const r = await updater.checkLatest(get, app.getVersion());
      if (!r.newer) { fs.rmSync(dir(), { recursive: true, force: true }); return set({ state: 'latest', version: r.latest, checkedAt: Date.now() }); }
      const why = r.asset ? updater.blocked(app, fl) : 'The installer for this computer isn\u2019t ready yet.';
      const common = { version: r.latest, notes: String(r.notes || '').slice(0, 1500), url: r.url, checkedAt: Date.now() };
      if (why) return set({ state: 'manual', why, ...common });
      fs.mkdirSync(dir(), { recursive: true }); const file = path.join(dir(), path.basename(r.asset.name));
      for (const n of fs.readdirSync(dir())) if (n !== path.basename(file)) fs.rmSync(path.join(dir(), n), { force: true });
      if (!updater.verify(file, r.asset)) {
        set({ state: 'downloading', pct: 0, ...common });
        await updater.download(get, r.asset.url, file, (p) => { const pct = p.total ? Math.round(p.got / p.total * 100) : 0; if (pct !== st.pct) set({ pct }); });
        if (!updater.verify(file, r.asset)) { fs.rmSync(file, { force: true }); throw new Error('The download was damaged. It will be tried again later.'); }
      }
      staged = file; return set({ state: 'ready', ...common });
    } catch (e) {
      return set({ state: 'error', error: /404/.test(e.message) ? 'No release has been published yet.' : /damaged/.test(e.message) ? e.message : 'Couldn\u2019t reach GitHub. Are you online?' });
    }
  }
  function check() { if (staged) return Promise.resolve(st); if (!running) running = look().finally(() => { running = null; }); return running; }
  function apply(relaunch) { if (!staged || installing) return; installing = true; updater.install(staged, app, fl, relaunch); }
  function install() {
    if (!staged) throw new Error('The update hasn\u2019t finished downloading yet.');
    const b = o.busy && o.busy(); if (b) throw new Error(b);
    apply(true); if (o.beforeQuit) o.beforeQuit(); setTimeout(() => app.quit(), 300); return true;
  }
  app.on('will-quit', () => { if (on()) { try { apply(false); } catch { /* offered again next time */ } } });
  app.whenReady().then(() => {
    if (!app.isPackaged) return;
    if (o.powerMonitor) o.powerMonitor.on('shutdown', () => { staged = null; });      // never start replacing files while the computer turns off
    app.on('browser-window-created', (e, w) => w.on('session-end', () => { staged = null; }));
    const tick = () => { if (on()) check(); }; setTimeout(tick, 5000); setInterval(tick, 4 * 3600e3).unref();
  });
  return { check, install, state: () => st };
};
